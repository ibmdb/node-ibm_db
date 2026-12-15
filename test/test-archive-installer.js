'use strict';

var assert = require('assert');
var fs = require('fs');
var os = require('os');
var path = require('path');
var zlib = require('zlib');
var crc32 = require('buffer-crc32');
var fse = require('fs-extra');
var tar = require('tar-fs');
var extract = require('../installer/extract');

var root = fs.mkdtempSync(path.join(os.tmpdir(), 'ibm-db-archive-'));
var completed = false;
process.on('beforeExit', function () {
  if (!completed) {
    fse.removeSync(root);
    throw new Error('Archive extraction did not complete');
  }
});

function zipFile(name, data, options) {
  options = options || {};
  var filename = Buffer.from(name);
  var body = Buffer.from(data);
  var crc = crc32.unsigned(body);
  var local = Buffer.alloc(30);
  var central = Buffer.alloc(46);
  var end = Buffer.alloc(22);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(options.method || 0, 8);
  local.writeUInt32LE(options.badCrc ? (crc ^ 1) >>> 0 : crc, 14);
  local.writeUInt32LE(body.length, 18);
  local.writeUInt32LE(body.length, 22);
  local.writeUInt16LE(filename.length, 26);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(0x0314, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(options.method || 0, 10);
  central.writeUInt32LE(options.badCrc ? (crc ^ 1) >>> 0 : crc, 16);
  central.writeUInt32LE(body.length, 20);
  central.writeUInt32LE(body.length, 24);
  central.writeUInt16LE(filename.length, 28);
  if (options.symlink) central.writeUInt32LE(0xA0000000, 38);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + filename.length, 12);
  end.writeUInt32LE(local.length + filename.length + body.length, 16);
  return Buffer.concat([local, filename, body, central, filename, end]);
}

function runZip(name, contents, selected, output, callback) {
  var archive = path.join(root, name + '.zip');
  var destination = path.join(root, name);
  fs.mkdirSync(destination);
  fs.writeFileSync(archive, contents);
  extract.zip(archive, destination, selected, output, function (err) {
    callback(err, destination);
  });
}

function finish(err) {
  completed = true;
  fse.removeSync(root);
  if (err) throw err;
  console.log('Installer archive extraction tests passed.');
}

function run() {
  runZip('driver', zipFile('clidriver/bin/db2', 'driver'), null, null, function (err, destination) {
    assert.ifError(err);
    assert.strictEqual(fs.readFileSync(path.join(destination, 'clidriver', 'bin', 'db2'), 'utf8'), 'driver');
    runZip('binary', zipFile('build/Release/odbc_bindings_win.node', 'binary'),
      'build/Release/odbc_bindings_win.node', 'build/Release/odbc_bindings.node',
      function (err, directory) {
        assert.ifError(err);
        assert.strictEqual(fs.readFileSync(path.join(directory, 'build', 'Release', 'odbc_bindings.node'), 'utf8'), 'binary');
        runZip('missing', zipFile('other', 'binary'), 'wanted', 'output', function (err) {
          assert.ok(err && /not found/.test(err.message));
          runZip('crc', zipFile('clidriver/file', 'bad', { badCrc: true }), null, null, function (err, directory) {
            assert.ok(err && /CRC/.test(err.message));
            assert.strictEqual(fs.existsSync(path.join(directory, 'clidriver', 'file')), false);
            runZip('method', zipFile('clidriver/file', 'bad', { method: 99 }), null, null, function (err) {
              assert.ok(err);
              runZip('traversal', zipFile('../escape', 'bad'), null, null, function (err) {
                assert.ok(err);
                runZip('symlink', zipFile('clidriver/link', 'outside', { symlink: true }), null, null, function (err) {
                  assert.ok(err && /Unsafe ZIP entry/.test(err.message));
                  testBundledBinary();
                });
              });
            });
          });
        });
      });
  });
}

function testBundledBinary() {
  var destination = path.join(root, 'bundled');
  fs.mkdirSync(destination);
  extract.zip(path.join(__dirname, '..', 'build.zip'), destination,
    'build/Release/odbc_bindings_win.node', 'build/Release/odbc_bindings.node',
    function (err) {
      assert.ifError(err);
      assert.ok(fs.statSync(path.join(destination, 'build', 'Release', 'odbc_bindings.node')).size > 0);
      testTar();
    });
}

function testTar() {
  var source = path.join(root, 'tar-source');
  var destination = path.join(root, 'tar-output');
  var archive = path.join(root, 'driver.tar.gz');
  fs.mkdirSync(source);
  fs.mkdirSync(destination);
  fs.writeFileSync(path.join(source, 'driver'), 'tar driver');
  if (process.platform !== 'win32') {
    fs.symlinkSync('driver', path.join(source, 'driver-a'));
    fs.symlinkSync('driver-a', path.join(source, 'driver-z'));
  }
  tar.pack(source).pipe(zlib.createGzip()).pipe(fs.createWriteStream(archive)).on('finish', function () {
    extract.tarGz(archive, destination, function (err) {
      assert.ifError(err);
      assert.strictEqual(fs.readFileSync(path.join(destination, 'driver'), 'utf8'), 'tar driver');
      if (process.platform !== 'win32') {
        assert.strictEqual(fs.readFileSync(path.join(destination, 'driver-z'), 'utf8'), 'tar driver');
        assert.strictEqual(fs.readlinkSync(path.join(destination, 'driver-z')), 'driver');
      }
      fs.writeFileSync(archive, 'invalid gzip');
      extract.tarGz(archive, destination, function (error) {
        assert.ok(error);
        if (process.platform === 'win32') return finish();
        testUnsafeTarAlias();
      });
    });
  });
}

function testUnsafeTarAlias() {
  var source = path.join(root, 'unsafe-source');
  var destination = path.join(root, 'unsafe-output');
  var archive = path.join(root, 'unsafe.tar.gz');
  fs.mkdirSync(source);
  fs.mkdirSync(destination);
  fs.writeFileSync(path.join(root, 'outside'), 'outside');
  fs.symlinkSync(path.join(root, 'outside'), path.join(destination, 'existing'));
  fs.symlinkSync('existing', path.join(source, 'alias'));
  tar.pack(source).pipe(zlib.createGzip()).pipe(fs.createWriteStream(archive)).on('finish', function () {
    extract.tarGz(archive, destination, function (err) {
      assert.ok(err && /Unsafe tar symlink/.test(err.message));
      assert.strictEqual(fs.readFileSync(path.join(root, 'outside'), 'utf8'), 'outside');
      fs.unlinkSync(path.join(destination, 'existing'));
      fs.symlinkSync('missing', path.join(destination, 'existing'));
      extract.tarGz(archive, destination, function (error) {
        assert.ok(error && error.code === 'ENOENT');
        finish();
      });
    });
  });
}

run();
