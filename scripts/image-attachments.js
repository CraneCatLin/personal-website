const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { fromMarkdown } = require('mdast-util-from-markdown');
const markdown = require('../frontend/libs/js/markdown-it.min.js')();
const { isPublishablePath, listPublicFiles } = require('./publish-policy');

const archive = 'public/attachments/';
const imageExtension = /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|svg|webp)$/i;
const siteHosts = new Set(['cranecat.cn', 'www.cranecat.cn']);
const compareKey = value => value.normalize('NFC').toLowerCase();
const posix = path.posix;
const isSiteImage = file => !file.startsWith('libs/') && imageExtension.test(file) && isPublishablePath(file);
const isArchived = file => file.startsWith(archive) && posix.dirname(file) === archive.slice(0, -1);
const encodePath = value => value.split('/').map(encodeURIComponent).join('/')
    .replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase());
const digest = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function readImageAliases(files, aliasFile) {
    if (!fs.existsSync(aliasFile)) return new Map();
    const archiveFiles = new Set(files);
    const aliases = new Map();
    for (const [oldPath, newPath] of Object.entries(JSON.parse(fs.readFileSync(aliasFile, 'utf8')))) {
        if (!isSiteImage(oldPath) || oldPath.includes('\\') || isArchived(oldPath) ||
            typeof newPath !== 'string' || newPath.includes('\\') || !isArchived(newPath) || !isSiteImage(newPath)) {
            throw new Error(`图片旧地址映射无效：${oldPath}`);
        }
        if (archiveFiles.has(newPath)) aliases.set(oldPath, newPath);
    }
    return aliases;
}

function planImages(sourceDir, files) {
    const moves = new Map();
    const occupied = new Map(files.filter(file => file.startsWith(archive)).map(file => [compareKey(file), file]));
    const sources = new Map(files.map(file => [file, file]));
    for (const file of files.filter(isSiteImage)) {
        const name = posix.basename(file);
        const preferred = archive + name;
        if (isArchived(file)) {
            moves.set(file, file);
            continue;
        }
        const hash = digest(path.join(sourceDir, file));
        const extension = posix.extname(name);
        let target = preferred;
        for (let suffix = 0; occupied.has(compareKey(target)); suffix++) {
            const existing = occupied.get(compareKey(target));
            const existingSource = sources.get(existing);
            if (imageExtension.test(existing) && digest(path.join(sourceDir, existingSource)) === hash) {
                target = existing;
                break;
            }
            const serial = suffix ? `-${suffix + 1}` : '';
            target = `${archive}${name.slice(0, -extension.length)}-${hash.slice(0, 12)}${serial}${extension}`;
        }
        moves.set(file, target);
        occupied.set(compareKey(target), target);
        if (!sources.has(target)) sources.set(target, file);
    }
    return moves;
}

function makeResolver(moves, aliases) {
    const byPath = new Map();
    const destinations = new Set(moves.values());
    for (const [oldPath, newPath] of [...aliases, ...moves, ...[...destinations].map(file => [file, file])]) {
        byPath.set(compareKey(oldPath), newPath);
    }

    return (value, file, wiki = false) => {
        const urlMatch = /^(?:(?:[a-z][a-z0-9+.-]*:)?\/\/)([^/]+)(\/.*)?$/i.exec(value);
        if (urlMatch && !siteHosts.has(urlMatch[1].toLowerCase())) return null;
        if (!urlMatch && /^[a-z][a-z0-9+.-]*:/i.test(value)) return null;
        const [, pathname, suffix] = /^([^?#]*)(.*)$/.exec(urlMatch ? (urlMatch[2] || '') : value);
        let decoded;
        try { decoded = decodeURIComponent(pathname); }
        catch { decoded = pathname; }
        if (!imageExtension.test(decoded) || !posix.extname(decoded)) return null;

        const fromNote = file.startsWith('public/') && /\.md$/i.test(file);
        const relative = posix.normalize(posix.join(posix.dirname(file), decoded));
        const rootPath = decoded.replace(/^\/+/, '');
        if (rootPath.startsWith('libs/') || relative.startsWith('libs/')) return null;
        const candidates = urlMatch ? [rootPath] : decoded.startsWith('/')
            ? [rootPath, 'public/' + rootPath]
            : [relative, 'public/' + rootPath, rootPath];
        let target = candidates.map(candidate => byPath.get(compareKey(candidate))).find(Boolean);
        if (!target) {
            const tail = compareKey(rootPath.replace(/^(?:\.\.?\/)+/, ''));
            let matches = new Set([...byPath].filter(([name]) => name.endsWith('/' + tail)).map(([, dest]) => dest));
            if (!matches.size) {
                const basename = '/' + compareKey(posix.basename(rootPath));
                matches = new Set([...byPath].filter(([name]) => name.endsWith(basename)).map(([, dest]) => dest));
            }
            if (matches.size !== 1) throw new Error(`${file}：${matches.size ? '有多个同名图片' : '找不到图片'} ${value}`);
            [target] = matches;
        }
        if (wiki) return encodePath(posix.relative(posix.dirname(file), target)) + suffix;
        const newPath = fromNote && !urlMatch && !decoded.startsWith('/')
            ? posix.relative(posix.dirname(file), target)
            : '/' + target;
        return (urlMatch ? value.slice(0, value.length - (urlMatch[2] || '').length) : '') + encodePath(newPath) + suffix;
    };
}

function rewriteWebSource(text, resolve, extension) {
    if (/^\.m?js$/i.test(extension)) {
        return text.replace(/(["'`])((?:(?!\1)[^\\\r\n]|\\.)*)\1/g, (match, quote, value) => {
            if (value.includes('${')) return match;
            const updated = resolve(value);
            return !updated || value === updated ? match : quote + updated + quote;
        });
    }
    text = text.replace(/url\(\s*(?:(["'])(.*?)\1|([^\s)]+))\s*\)/gi, (match, quote, quoted, unquoted) => {
        const value = quoted ?? unquoted;
        return match.replace(value, () => resolve(value) ?? value);
    });
    if (extension === '.css') return text;
    return text.replace(/(\s)(src|href|poster|srcset)\s*=\s*(?:(["'])(.*?)\3|([^\s>"']+))/gi,
        (match, space, attribute, quote, quoted, unquoted) => {
            const value = quoted ?? unquoted;
            const updated = attribute.toLowerCase() === 'srcset'
                ? (value.includes('data:') ? value : value.replace(/(?:^|,)\s*([^\s,]+)/g, (candidate, url) => candidate.replace(url, () => resolve(url) ?? url)))
                : (resolve(value) ?? value);
            return match.replace(value, () => updated);
        });
}

function rewriteMarkdown(text, resolve) {
    const edits = [];
    const protectedRanges = [];
    const escapeLabel = label => label.replace(/[\[\]\\]/g, '\\$&');
    function visit(node) {
        const start = node.position.start.offset;
        const end = node.position.end.offset;
        const raw = text.slice(start, end);
        if (node.type === 'image' || node.type === 'link' || node.type === 'definition') {
            protectedRanges.push([start, end]);
            const url = resolve(node.url);
            if (url && url !== node.url) {
                const state = new markdown.inline.State(raw, markdown, {}, []);
                const labelEnd = markdown.helpers.parseLinkLabel(state, raw.startsWith('!') ? 1 : 0, false);
                const opening = (node.type === 'definition' ? /^:\s*/ : /^\(\s*/).exec(raw.slice(labelEnd + 1));
                if (!opening) throw new Error(`无法改写图片链接 ${raw}`);
                const destinationStart = labelEnd + 1 + opening[0].length;
                const destination = markdown.helpers.parseLinkDestination(raw, destinationStart, raw.length);
                if (!destination.ok) throw new Error(`无法读取图片路径 ${raw}`);
                edits.push([start + destinationStart, start + destination.pos, url]);
            }
        }
        if (node.type === 'code' || node.type === 'inlineCode' || node.type === 'imageReference' || node.type === 'linkReference') {
            protectedRanges.push([start, end]);
        }
        if (node.type === 'html') {
            protectedRanges.push([start, end]);
            const html = rewriteWebSource(raw, resolve, '.html');
            if (html !== raw) edits.push([start, end, html]);
        }
        for (const child of node.children || []) visit(child);
    }
    visit(fromMarkdown(text));
    // Wikilink 的文件名可能被 CommonMark 拆成强调等多个节点，因此扫描原文。
    for (const match of text.matchAll(/(?<!\\)(!?)\[\[([^\]\r\n|]+)(?:\|([^\]\r\n]+))?\]\]|(?<!\\)!\[([^\]\r\n]*)\](?:\[([^\]\r\n]+)\]|\(([^)\r\n]+)\))/g)) {
        const start = match.index;
        const end = start + match[0].length;
        if (protectedRanges.some(([left, right]) => start < right && end > left)) continue;
        const [, embed, wikiPath, option, oldAlt, oldPath, inlinePath] = match;
        const legacySize = inlinePath?.match(/\s+=\s*(\d+(?:\s*x\s*\d+)?)\s*$/);
        const target = (wikiPath ?? oldPath ?? inlinePath.slice(0, legacySize?.index)).trim();
        const url = resolve(target, true);
        if (!url) continue;
        const alt = escapeLabel(oldAlt ?? posix.basename(target));
        const size = option?.trim() ?? legacySize?.[1].replace(/\s+/g, '');
        const label = size ? (embed === '' ? escapeLabel(size) : `${alt}|${size}`) : alt;
        edits.push([start, end, `${embed === '' ? '' : '!'}[${label}](${url})`]);
    }
    for (const [start, end, value] of edits.sort(([a], [b]) => b - a)) {
        text = text.slice(0, start) + value + text.slice(end);
    }
    return text;
}

function replaceFile(file, data) {
    const temporary = path.join(path.dirname(file), `.image-attachments-${randomUUID()}.tmp`);
    try {
        fs.writeFileSync(temporary, data, { flag: 'wx' });
        fs.renameSync(temporary, file);
    } finally {
        if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
}

function organizeImages(sourceDir, aliasFile, { dryRun = false } = {}) {
    const files = listPublicFiles(sourceDir);
    const moves = planImages(sourceDir, files);
    const aliases = readImageAliases(files, aliasFile);
    const resolve = makeResolver(moves, aliases);
    const changes = new Map();
    for (const file of files.filter(file => !file.startsWith('libs/'))) {
        const source = path.join(sourceDir, file);
        const isNote = file.startsWith('public/') && /\.md$/i.test(file);
        if (!isNote && !/\.(?:html|css|m?js)$/i.test(file)) continue;
        const before = fs.readFileSync(source, 'utf8');
        const resolveInFile = (value, wiki) => resolve(value, file, wiki);
        const after = isNote ? rewriteMarkdown(before, resolveInFile) : rewriteWebSource(before, resolveInFile, posix.extname(file));
        if (after !== before) changes.set(file, { before, after });
    }
    const moving = [...moves].filter(([from, to]) => from !== to);
    if (dryRun) return { moves: moving, rewritten: [...changes.keys()] };

    // 先写新图片和新链接，只有这些步骤成功后才删除原文件。
    if (moving.length) fs.mkdirSync(path.join(sourceDir, archive), { recursive: true });
    for (const [from, to] of moving) {
        const target = path.join(sourceDir, to);
        if (!fs.existsSync(target)) fs.copyFileSync(path.join(sourceDir, from), target, fs.constants.COPYFILE_EXCL);
        if (digest(target) !== digest(path.join(sourceDir, from))) throw new Error(`图片在整理期间改变：${from}`);
        if (!aliases.has(from)) aliases.set(from, to);
    }
    for (const [file, { before, after }] of changes) {
        const source = path.join(sourceDir, file);
        if (fs.readFileSync(source, 'utf8') !== before) throw new Error(`文件在整理期间改变：${file}`);
        replaceFile(source, after);
    }
    if (moving.length) {
        replaceFile(aliasFile, JSON.stringify(Object.fromEntries([...aliases].sort()), null, 2) + '\n');
    }
    for (const [from, to] of moving) {
        const source = path.join(sourceDir, from);
        if (digest(source) !== digest(path.join(sourceDir, to))) throw new Error(`图片在整理期间改变：${from}`);
        fs.unlinkSync(source);
    }
    return { moves: moving, rewritten: [...changes.keys()] };
}

const defaultAliasFile = path.join(__dirname, 'image-aliases.json');
if (require.main === module) {
    const result = organizeImages(path.resolve(__dirname, '../frontend'), defaultAliasFile, { dryRun: process.argv.includes('--dry-run') });
    console.log(JSON.stringify(result, null, 2));
}
module.exports = { organizeImages, readImageAliases, defaultAliasFile };
