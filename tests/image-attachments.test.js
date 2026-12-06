const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { organizeImages } = require('../scripts/image-attachments');
const { preparePublish } = require('../scripts/prepare-publish');

function fixture(t, files) {
    const dist = path.resolve(__dirname, '../dist');
    fs.mkdirSync(dist, { recursive: true });
    const root = fs.mkdtempSync(path.join(dist, 'image-attachments-test-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const source = path.join(root, 'frontend');
    const output = path.join(root, 'site');
    const aliases = path.join(root, 'aliases.json');
    function write(file, content) {
        const name = path.join(source, file);
        fs.mkdirSync(path.dirname(name), { recursive: true });
        fs.writeFileSync(name, content);
    }
    for (const [file, content] of Object.entries(files)) write(file, content);
    return { source, aliases, output, write, read: file => fs.readFileSync(path.join(source, file), 'utf8') };
}

test('archives images and rewrites Markdown, embeds and hardcoded paths without touching code or private files', t => {
    const { source, aliases, output, write, read } = fixture(t, {
        'images/background.png': 'background',
        'js/ripple.js': 'const image = "/images/background.png";',
        'style.css': 'body { background: url(/images/background.png); }',
        'index.html': '<img src="/images/background.png">',
        'public/photo one.png': 'photo',
        'public/topic/图(1).png': '图',
        'public/.obsidian/private.png': 'private',
        'libs/vendor.png': 'vendor',
        'public/topic/note.md': [
            '![[photo one.png | 300]]', '![原 Alt](<图(1).png> "title")', '![引用][photo]',
            '[photo]: </public/photo one.png> "reference title"',
            '![旧尺寸](photo one.png =320x200)',
            '![失效引用][./old/photo one.png]',
            '[[photo one.png|打开原图]]',
            '<img alt="photo one.png" srcset="photo%20one.png 1x, %E5%9B%BE%281%29.png 2x">',
            '![外链](https://example.org/photo.png)', '`![[private.png]]`',
            '```md\n![[private.png]]\n```'
        ].join('\n\n')
    });
    const plan = organizeImages(source, aliases, { dryRun: true });
    assert.equal(plan.moves.length, 3);
    assert.equal(read('public/photo one.png'), 'photo');
    assert.deepEqual(organizeImages(source, aliases), plan);
    const note = read('public/topic/note.md');
    assert.match(note, /!\[photo one\.png\|300\]\(\.\.\/attachments\/photo%20one\.png\)/);
    assert.match(note, /!\[原 Alt\]\(\.\.\/attachments\/%E5%9B%BE%281%29\.png "title"\)/);
    assert.match(note, /\[photo\]: \/public\/attachments\/photo%20one\.png "reference title"/);
    assert.match(note, /!\[旧尺寸\|320x200\]\(\.\.\/attachments\/photo%20one\.png\)/);
    assert.match(note, /!\[失效引用\]\(\.\.\/attachments\/photo%20one\.png\)/);
    assert.match(note, /\[打开原图\]\(\.\.\/attachments\/photo%20one\.png\)/);
    assert.match(note, /alt="photo one\.png" srcset="\.\.\/attachments\/photo%20one\.png 1x,/);
    assert.ok(note.includes('https://example.org/photo.png'));
    assert.ok(note.includes('`![[private.png]]`'));
    assert.ok(note.includes('```md\n![[private.png]]\n```'));
    for (const file of ['style.css', 'index.html', 'js/ripple.js']) assert.ok(read(file).includes('/public/attachments/background.png'));
    assert.equal(read('public/.obsidian/private.png'), 'private');
    assert.equal(read('libs/vendor.png'), 'vendor');
    assert.equal(fs.existsSync(path.join(source, 'public/photo one.png')), false);
    assert.deepEqual(organizeImages(source, aliases), { moves: [], rewritten: [] });

    write('public/new/deep/new.png', 'new');
    write('public/new/new.md', '![[photo one.png]]\n\n![新图](missing/location/new.png)');
    organizeImages(source, aliases);
    assert.match(read('public/new/new.md'), /\.\.\/attachments\/photo%20one\.png/);
    assert.match(read('public/new/new.md'), /\.\.\/attachments\/new\.png/);

    preparePublish(source, output, aliases);
    assert.equal(fs.readFileSync(path.join(output, 'public/photo one.png'), 'utf8'), 'photo');
    assert.equal(fs.readFileSync(path.join(output, 'public/attachments/photo one.png'), 'utf8'), 'photo');
    assert.equal(fs.readFileSync(path.join(output, 'images/background.png'), 'utf8'), 'background');
});

test('keeps same-name images with different content, merges equal ones and stops before moving ambiguous references', t => {
    const { source, aliases, write, read } = fixture(t, {
        'public/first/same.png': 'first',
        'public/second/same.png': 'second',
        'public/third/same.png': 'first',
        'public/note.md': '![[same.png]]'
    });
    assert.throws(() => organizeImages(source, aliases), /多个同名图片/);
    assert.equal(read('public/second/same.png'), 'second');
    assert.equal(fs.existsSync(path.join(source, 'public/attachments')), false);
    write('public/note.md', '![[first/same.png]]\n\n![[second/same.png]]\n\n![[third/same.png]]');
    const plan = organizeImages(source, aliases);
    const destinations = Object.fromEntries(plan.moves);
    assert.equal(destinations['public/first/same.png'], destinations['public/third/same.png']);
    assert.match(destinations['public/second/same.png'], /^public\/attachments\/same-[a-f0-9]+\.png$/);
    assert.equal(read(destinations['public/second/same.png']), 'second');
    assert.deepEqual(organizeImages(source, aliases), { moves: [], rewritten: [] });
});
