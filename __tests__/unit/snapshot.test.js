'use strict';

const fs = require('fs');
const path = require('path');

const { Diagnostics, CODES } = require('../../src/diag');
const { loadCompileConfig } = require('../../src/config/load');
const { syncLibrary, checkDrift, hashMatches } = require('../../src/snapshot');
const { listFilesRelative } = require('../../src/util');
const { NULL_LOG } = require('../../src/log');
const { collectingLog } = require('../helpers/log');
const { withTmpDir, writeTree } = require('../helpers/project');

let tmpDir;

beforeEach(() => { tmpDir = withTmpDir(); });

function writeFile(rel, content) {
  writeTree(tmpDir, { [rel]: content });
  return path.join(tmpDir, rel);
}

/** A minimal project: one library entry ("main") with a .cl.yaml item, a companion .md
 * note (imports:/variants survive a raw-byte copy — a differently-suffixed file beside a
 * component is the sharpest test of "no re-serialization"), and structure.input.snapshot set. */
function buildProject() {
  writeFile('main-lib/thing.cl.yaml', 'id: Thing\nname: Thing\n');
  writeFile('main-lib/thing.notes.md', '# notes\n');
  const cfgPath = path.join(tmpDir, 'compile.cl.yaml');
  fs.writeFileSync(cfgPath, [
    'version: 4',
    'structure:',
    '  output: ./out',
    '  reports: ./reports',
    '  input:',
    '    library:',
    '      main: ./main-lib',
    '    snapshot: ./snapshot',
  ].join('\n') + '\n', 'utf8');
  const diagnostics = new Diagnostics();
  const config = loadCompileConfig(cfgPath, { diagnostics });
  return { config, diagnostics };
}

describe('listFilesRelative — the full-tree lister', () => {
  test('is not suffix-filtered: it lists every file type under a directory', () => {
    writeFile('tree/a.cl.yaml', 'a');
    writeFile('tree/b.md', 'b');
    writeFile('tree/sub/c.txt', 'c');
    const files = listFilesRelative(path.join(tmpDir, 'tree'));
    expect(files.sort()).toEqual(['a.cl.yaml', 'b.md', 'sub/c.txt']);
  });

  test('.cl.yaml files are included in a snapshot copy (pinning the open question from Step 0)', () => {
    writeFile('tree2/component.cl.yaml', 'x');
    const files = listFilesRelative(path.join(tmpDir, 'tree2'));
    expect(files).toContain('component.cl.yaml');
  });
});

describe('syncLibrary — the freeze', () => {
  test('copies every file byte-identical into snapshot/<name>/, including a companion .md', () => {
    const { config } = buildProject();
    const result = syncLibrary(config);

    const yamlOut = path.join(config._resolvedSnapshot, 'main', 'thing.cl.yaml');
    const mdOut = path.join(config._resolvedSnapshot, 'main', 'thing.notes.md');
    expect(fs.readFileSync(yamlOut, 'utf8')).toBe('id: Thing\nname: Thing\n');
    expect(fs.readFileSync(mdOut, 'utf8')).toBe('# notes\n');
    expect(result.filesWritten).toBe(2);
  });

  test('writes a valid manifest.json (manifestVersion 2, syncedAt, library section, no requiresRoles)', () => {
    const { config } = buildProject();
    syncLibrary(config);

    const manifest = JSON.parse(fs.readFileSync(path.join(config._resolvedSnapshot, 'manifest.json'), 'utf8'));
    expect(manifest.manifestVersion).toBe(2);
    expect(typeof manifest.syncedAt).toBe('string');
    expect(manifest.library.main.source).toBe(path.join(tmpDir, 'main-lib'));
    expect(manifest.library.main.files['thing.cl.yaml']).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(manifest).not.toHaveProperty('requiresRoles');
    expect(manifest.library.main).not.toHaveProperty('requiresRoles');
  });

  test('a second sync after a live edit updates the manifest and writes sync-diff.txt describing the change', () => {
    const { config } = buildProject();
    syncLibrary(config);

    fs.writeFileSync(path.join(tmpDir, 'main-lib', 'thing.cl.yaml'), 'id: Thing\nname: Changed\n', 'utf8');
    syncLibrary(config);

    const manifest = JSON.parse(fs.readFileSync(path.join(config._resolvedSnapshot, 'manifest.json'), 'utf8'));
    expect(fs.readFileSync(path.join(config._resolvedSnapshot, 'main', 'thing.cl.yaml'), 'utf8'))
      .toBe('id: Thing\nname: Changed\n');

    const diffReport = fs.readFileSync(path.join(config._resolvedReports, 'snapshot', 'sync-diff.txt'), 'utf8');
    expect(diffReport).toContain('changed: thing.cl.yaml');
    expect(manifest.library.main.files['thing.cl.yaml']).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test('first-ever sync (no previous manifest) reports everything as new', () => {
    const { config } = buildProject();
    syncLibrary(config);
    const diffReport = fs.readFileSync(path.join(config._resolvedReports, 'snapshot', 'sync-diff.txt'), 'utf8');
    expect(diffReport).toContain('all new (no previous snapshot entry)');
  });

  test('a freeze with nothing to change rewrites the report to say so and leaves the manifest untouched', () => {
    const { config } = buildProject();
    syncLibrary(config);
    fs.writeFileSync(path.join(tmpDir, 'main-lib', 'thing.cl.yaml'), 'id: Thing\nname: Changed\n', 'utf8');
    syncLibrary(config);
    const report = path.join(config._resolvedReports, 'snapshot', 'sync-diff.txt');
    expect(fs.readFileSync(report, 'utf8')).toContain('changed: thing.cl.yaml');
    const manifestPath = path.join(config._resolvedSnapshot, 'manifest.json');
    const manifestBefore = fs.readFileSync(manifestPath, 'utf8');

    const result = syncLibrary(config);

    expect(fs.readFileSync(report, 'utf8')).toBe('Library "main": no changes.\n');
    expect(fs.readFileSync(manifestPath, 'utf8')).toBe(manifestBefore);
    expect(result.filesWritten).toBe(0);
  });

  test('a freeze with nothing to change still raises CL0116 for a library whose items do not validate', () => {
    const { config } = buildProject();
    writeFile('main-lib/thing.cl.yaml', 'id: Thing\nname: Thing\nweird: nope\n');
    syncLibrary(config, { diagnostics: new Diagnostics() });

    const diagnostics = new Diagnostics();
    syncLibrary(config, { diagnostics });

    expect(diagnostics.all.some((d) => d.code === CODES.LIBRARY_ROLE_SCAN_REFUSED)).toBe(true);
  });

  test('a freeze deletes a folder no manifest names and lists it in the report and the returned changes', () => {
    const { config } = buildProject();
    syncLibrary(config);
    writeFile('snapshot/old-lib/a.txt', 'a');

    const result = syncLibrary(config);

    expect(fs.existsSync(path.join(config._resolvedSnapshot, 'old-lib'))).toBe(false);
    expect(result.removedFolders).toEqual(['old-lib']);
    expect(result.changes).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'old-lib', kind: 'leftover', removed: ['a.txt'] }),
    ]));
    const report = fs.readFileSync(path.join(config._resolvedReports, 'snapshot', 'sync-diff.txt'), 'utf8');
    expect(report).toContain('Unlisted folder "old-lib": removed, no longer used by this project.');
    expect(report).toContain('  removed: a.txt');
  });

  test('a re-sync after a source file is removed prunes it from snapshot/<name>/ and the manifest', () => {
    writeFile('main-lib/extra.cl.yaml', 'id: Extra\nname: Extra\n');
    const { config } = buildProject();
    syncLibrary(config);
    const pruned = path.join(config._resolvedSnapshot, 'main', 'extra.cl.yaml');
    expect(fs.existsSync(pruned)).toBe(true);

    fs.rmSync(path.join(tmpDir, 'main-lib', 'extra.cl.yaml'));
    syncLibrary(config);

    expect(fs.existsSync(pruned)).toBe(false);
    // The kept files are untouched.
    expect(fs.existsSync(path.join(config._resolvedSnapshot, 'main', 'thing.cl.yaml'))).toBe(true);
    const manifest = JSON.parse(fs.readFileSync(path.join(config._resolvedSnapshot, 'manifest.json'), 'utf8'));
    // Array form: the keys contain dots, which toHaveProperty would otherwise read as a path.
    expect(Object.keys(manifest.library.main.files)).not.toContain('extra.cl.yaml');
    expect(Object.keys(manifest.library.main.files)).toContain('thing.cl.yaml');
  });

  test('a re-sync removes a subdirectory left empty by the prune', () => {
    writeFile('main-lib/old/legacy.template', 'stale\n');
    const { config } = buildProject();
    syncLibrary(config);
    expect(fs.existsSync(path.join(config._resolvedSnapshot, 'main', 'old'))).toBe(true);

    fs.rmSync(path.join(tmpDir, 'main-lib', 'old'), { recursive: true, force: true });
    syncLibrary(config);

    expect(fs.existsSync(path.join(config._resolvedSnapshot, 'main', 'old'))).toBe(false);
    // The entry directory itself survives even though only the pruned subdir was under it.
    expect(fs.existsSync(path.join(config._resolvedSnapshot, 'main'))).toBe(true);
  });

  test('a pruned snapshot no longer trips checkDrift CL0114 (untracked snapshot file)', () => {
    writeFile('main-lib/extra.cl.yaml', 'id: Extra\nname: Extra\n');
    const { config } = buildProject();
    syncLibrary(config);
    fs.rmSync(path.join(tmpDir, 'main-lib', 'extra.cl.yaml'));
    syncLibrary(config);

    const diagnostics = new Diagnostics();
    checkDrift(config, diagnostics, NULL_LOG);
    expect(diagnostics.all.find((d) => d.code === CODES.SNAPSHOT_FILE_UNTRACKED)).toBeUndefined();
  });
});

describe('requiresRoles — computed by elimination', () => {
  test('a {$X} token that resolves to no item id anywhere in the set is published as a required role', () => {
    writeFile('main-lib/thing.cl.yaml', 'id: Thing\nname: Thing\nbody:\n  Tagline: "{$LI} arrives."\n');
    const cfgPath = path.join(tmpDir, 'compile.cl.yaml');
    fs.writeFileSync(cfgPath, [
      'version: 4', 'structure:', '  output: ./out', '  input:', '    library:', '      main: ./main-lib',
      '    snapshot: ./snapshot',
    ].join('\n') + '\n', 'utf8');
    const config = loadCompileConfig(cfgPath, { diagnostics: new Diagnostics() });
    syncLibrary(config);

    const manifest = JSON.parse(fs.readFileSync(path.join(config._resolvedSnapshot, 'manifest.json'), 'utf8'));
    expect(manifest.library.main.requiresRoles).toEqual(['LI']);
  });

  test('a {$X} token that resolves to an item id in its own set is an ordinary reference, not a role', () => {
    writeFile('main-lib/a.cl.yaml', 'id: A\nname: A\n');
    writeFile('main-lib/b.cl.yaml', 'id: B\nname: B\nbody:\n  Tagline: "{$A} again."\n');
    const cfgPath = path.join(tmpDir, 'compile.cl.yaml');
    fs.writeFileSync(cfgPath, [
      'version: 4', 'structure:', '  output: ./out', '  input:', '    library:', '      main: ./main-lib',
      '    snapshot: ./snapshot',
    ].join('\n') + '\n', 'utf8');
    const config = loadCompileConfig(cfgPath, { diagnostics: new Diagnostics() });
    syncLibrary(config);

    const manifest = JSON.parse(fs.readFileSync(path.join(config._resolvedSnapshot, 'manifest.json'), 'utf8'));
    expect(manifest.library.main).not.toHaveProperty('requiresRoles');
  });

  test('a {$X} token that resolves in another snapshotted set is treated as resolved, not a role', () => {
    writeFile('main-lib/thing.cl.yaml', 'id: Thing\nname: Thing\nbody:\n  Tagline: "{$Other} again."\n');
    writeFile('other-lib/other.cl.yaml', 'id: Other\nname: Other\n');
    const cfgPath = path.join(tmpDir, 'compile.cl.yaml');
    fs.writeFileSync(cfgPath, [
      'version: 4', 'structure:', '  output: ./out', '  input:', '    library:',
      '      main: ./main-lib', '      other: ./other-lib', '    snapshot: ./snapshot',
    ].join('\n') + '\n', 'utf8');
    const config = loadCompileConfig(cfgPath, { diagnostics: new Diagnostics() });
    syncLibrary(config);

    const manifest = JSON.parse(fs.readFileSync(path.join(config._resolvedSnapshot, 'manifest.json'), 'utf8'));
    expect(manifest.library.main).not.toHaveProperty('requiresRoles');
  });

  test('a set whose own items do not validate raises CL0116 and gets no requiresRoles key', () => {
    // `weird:` is not a declared key on any item shape — a schema ERROR, not a warning.
    writeFile('main-lib/thing.cl.yaml', 'id: Thing\nname: Thing\nweird: nope\n');
    const cfgPath = path.join(tmpDir, 'compile.cl.yaml');
    fs.writeFileSync(cfgPath, [
      'version: 4', 'structure:', '  output: ./out', '  input:', '    library:', '      main: ./main-lib',
      '    snapshot: ./snapshot',
    ].join('\n') + '\n', 'utf8');
    const config = loadCompileConfig(cfgPath, { diagnostics: new Diagnostics() });
    const diagnostics = new Diagnostics();
    syncLibrary(config, { diagnostics });

    const refused = diagnostics.all.find((d) => d.code === CODES.LIBRARY_ROLE_SCAN_REFUSED);
    expect(refused).toBeDefined();
    expect(refused.severity).toBe('error');
    // File-only: the set's source directory, not a fabricated line into an item that failed to validate.
    expect(refused.file).toBe(path.join(tmpDir, 'main-lib'));

    const manifest = JSON.parse(fs.readFileSync(path.join(config._resolvedSnapshot, 'manifest.json'), 'utf8'));
    expect(manifest.library.main).not.toHaveProperty('requiresRoles');
    // The refusal does not stop the sync itself — the set's files are still frozen.
    expect(fs.existsSync(path.join(config._resolvedSnapshot, 'main', 'thing.cl.yaml'))).toBe(true);
  });
});

describe('checkDrift — the compile-time notice', () => {
  test('is a complete no-op when structure.input.snapshot is unset', () => {
    writeFile('lib2/thing.cl.yaml', 'id: T\n');
    const cfgPath = path.join(tmpDir, 'compile.cl.yaml');
    fs.writeFileSync(cfgPath, 'version: 4\nstructure:\n  output: ./out\n  input:\n    library:\n      main: ./lib2\n', 'utf8');
    const diagnostics = new Diagnostics();
    const config = loadCompileConfig(cfgPath, { diagnostics });
    const log = collectingLog();
    checkDrift(config, diagnostics, log);
    expect(log.lines).toEqual([]);
    expect(diagnostics.all.length).toBe(0);
  });

  test('prints nothing against a populated, unmodified snapshot', () => {
    const { config } = buildProject();
    syncLibrary(config);
    const diagnostics = new Diagnostics();
    const log = collectingLog();
    checkDrift(config, diagnostics, log);
    expect(log.lines).toEqual([]);
    expect(diagnostics.all.length).toBe(0);
  });

  test('prints exactly one informational drift line after a live edit, and raises nothing on the bus', () => {
    const { config } = buildProject();
    syncLibrary(config);
    fs.writeFileSync(path.join(tmpDir, 'main-lib', 'thing.cl.yaml'), 'id: Thing\nname: Edited\n', 'utf8');

    const diagnostics = new Diagnostics();
    const log = collectingLog();
    checkDrift(config, diagnostics, log);
    expect(log.lines.length).toBe(1);
    expect(log.lines[0]).toMatch(/Library "main" has 1 changed file\(s\) since last snapshot/);
    expect(diagnostics.all.length).toBe(0);
  });

  test('hand-editing a file under snapshot/<name>/ raises CL0115 as an ERROR', () => {
    const { config } = buildProject();
    syncLibrary(config);
    fs.writeFileSync(path.join(config._resolvedSnapshot, 'main', 'thing.cl.yaml'), 'id: Thing\nname: Corrupted\n', 'utf8');

    const diagnostics = new Diagnostics();
    checkDrift(config, diagnostics, NULL_LOG);

    const hashMismatch = diagnostics.all.find((d) => d.code === CODES.SNAPSHOT_HASH_MISMATCH);
    expect(hashMismatch).toBeDefined();
    expect(hashMismatch.severity).toBe('error');
    // File-only: the corrupted frozen file itself, named in the message and now in the location too.
    expect(hashMismatch.file).toBe(path.join(config._resolvedSnapshot, 'main', 'thing.cl.yaml'));
  });

  test('a manifest entry for a config-declared library name that is missing raises CL0113', () => {
    const { config } = buildProject();
    syncLibrary(config);
    const manifestPath = path.join(config._resolvedSnapshot, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    delete manifest.library.main;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

    const diagnostics = new Diagnostics();
    checkDrift(config, diagnostics, NULL_LOG);
    const missingEntry = diagnostics.all.find((d) => d.code === CODES.SNAPSHOT_MISSING_ENTRY);
    expect(missingEntry).toBeDefined();
    expect(missingEntry.severity).toBe('warn');
    // File-only: the manifest itself, since the missing entry has no per-item origin to name.
    expect(missingEntry.file).toBe(manifestPath);
  });

  test('an extra file under snapshot/<name>/ raises CL0114 at that file, and a deleted snapshot dir raises CL0111 at the directory', () => {
    const { config } = buildProject();
    syncLibrary(config);
    fs.writeFileSync(path.join(config._resolvedSnapshot, 'main', 'extra.cl.yaml'), 'id: Extra\n', 'utf8');

    const untracked = new Diagnostics();
    checkDrift(config, untracked, NULL_LOG);
    const fileUntracked = untracked.all.find((d) => d.code === CODES.SNAPSHOT_FILE_UNTRACKED);
    expect(fileUntracked).toBeDefined();
    expect(fileUntracked.file).toBe(path.join(config._resolvedSnapshot, 'main', 'extra.cl.yaml'));

    fs.rmSync(path.join(config._resolvedSnapshot, 'main'), { recursive: true, force: true });
    const dirMissing = new Diagnostics();
    checkDrift(config, dirMissing, NULL_LOG);
    const missingDir = dirMissing.all.find((d) => d.code === CODES.SNAPSHOT_DIR_MISSING);
    expect(missingDir).toBeDefined();
    expect(missingDir.file).toBe(path.join(config._resolvedSnapshot, 'main'));
  });
});

describe('hashMatches', () => {
  const crypto = require('crypto');
  const digest = (s) => 'sha256:' + crypto.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');

  test('a file matches the hash of the same text with other line endings', () => {
    const file = writeFile('a.yaml', 'one\ntwo\n');
    expect(hashMatches(file, digest('one\ntwo\n'))).toBe(true);
    expect(hashMatches(file, digest('one\r\ntwo\r\n'))).toBe(true);
    const crlf = writeFile('b.yaml', 'one\r\ntwo\r\n');
    expect(hashMatches(crlf, digest('one\ntwo\n'))).toBe(true);
  });

  test('a change to the text still fails', () => {
    const file = writeFile('a.yaml', 'one\ntwo\n');
    expect(hashMatches(file, digest('one\nthree\n'))).toBe(false);
  });
});
