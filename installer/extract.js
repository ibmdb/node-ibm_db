'use strict';

var fs = require('fs');
var path = require('path');
var zlib = require('zlib');
var Transform = require('stream').Transform;
var crc32 = require('buffer-crc32');
var pump = require('pump');
var tar = require('tar-fs');
var yauzl = require('yauzl');

exports.tarGz = function (archive, destination, callback) {
  var root = path.resolve(destination);
  var extraction = tar.extract(root, {
    map: function (header) {
      if (header.type !== 'symlink' || !header.linkname ||
          header.linkname === '.' || header.linkname === '..' ||
          /[/\\]/.test(header.linkname)) return header;

      var parent = path.resolve(root, path.dirname(header.name));
      var relativeParent = path.relative(root, parent);
      if (relativeParent === '..' || relativeParent.indexOf('..' + path.sep) === 0 ||
          path.isAbsolute(relativeParent)) return header;

      var target = path.join(parent, header.linkname);
      var targetExists = false;
      try {
        var targetStat = fs.lstatSync(target);
        targetExists = true;
        if (!targetStat.isSymbolicLink()) return header;

        var relativeTarget = path.relative(fs.realpathSync(root), fs.realpathSync(target));
        if (relativeTarget === '..' || relativeTarget.indexOf('..' + path.sep) === 0 ||
            path.isAbsolute(relativeTarget)) {
          throw new Error('Unsafe tar symlink: ' + header.name);
        }

        // Flatten existing aliases so tar-fs can validate the final target.
        header.linkname = path.relative(parent, path.resolve(root, relativeTarget)) || '.';
      } catch (err) {
        if (!targetExists && err.code === 'ENOENT') return header;
        process.nextTick(function () { extraction.destroy(err); });
      }
      return header;
    }
  });
  pump(fs.createReadStream(archive), zlib.createGunzip(), extraction, callback);
};

exports.zip = function (archive, destination, selectedEntry, outputName, callback) {
  var done = false;
  var found = false;
  var zip;

  function finish(err) {
    if (done) return;
    done = true;
    if (zip && err) zip.close();
    callback(err);
  }

  function makeDirectories(directory) {
    var relative = path.relative(destination, directory);
    var current = destination;
    if (!relative) return;
    relative.split(path.sep).forEach(function (part) {
      current = path.join(current, part);
      if (!fs.existsSync(current)) fs.mkdirSync(current);
      if (!fs.lstatSync(current).isDirectory()) {
        throw new Error('ZIP destination is not a directory: ' + current);
      }
    });
  }

  fs.readFile(archive, function (readError, data) {
    if (readError) return finish(readError);
    yauzl.fromBuffer(data, { lazyEntries: true }, openZip);
  });

  function openZip(err, file) {
    if (err) return finish(err);
    zip = file;
    zip.on('error', finish);
    zip.on('end', function () {
      if (selectedEntry && !found) return finish(new Error(selectedEntry + ' not found in ' + archive));
      finish();
    });
    zip.on('entry', function (entry) {
      if (selectedEntry && entry.fileName !== selectedEntry) return zip.readEntry();
      var name = selectedEntry ? outputName : entry.fileName;
      var target = path.resolve(destination, name);
      var relative = path.relative(destination, target);
      var mode = (entry.externalFileAttributes >>> 16) & 0xF000;
      if (!relative || relative === '..' || relative.indexOf('..' + path.sep) === 0 ||
          path.isAbsolute(relative) || mode === 0xA000) {
        return finish(new Error('Unsafe ZIP entry: ' + entry.fileName));
      }
      found = true;
      try {
        if (/\/$/.test(name)) {
          makeDirectories(target);
          return zip.readEntry();
        }
        makeDirectories(path.dirname(target));
      } catch (error) {
        return finish(error);
      }
      zip.openReadStream(entry, function (readError, input) {
        if (readError) return finish(readError);
        var checksum;
        var verify = new Transform({
          transform: function (chunk, encoding, next) {
            checksum = crc32(chunk, checksum);
            next(null, chunk);
          },
          flush: function (next) {
            var actual = checksum ? checksum.readUInt32BE(0) : 0;
            next(actual === entry.crc32 ? null : new Error('ZIP CRC mismatch: ' + entry.fileName));
          }
        });
        var output = fs.createWriteStream(target, { flags: 'wx' });
        var opened = false;
        output.on('open', function () { opened = true; });
        pump(input, verify, output, function (streamError) {
          if (streamError) {
            if (!opened) return finish(streamError);
            return fs.unlink(target, function (unlinkError) {
              if (unlinkError && unlinkError.code !== 'ENOENT') {
                streamError.message += '; could not remove incomplete file: ' + unlinkError.message;
              }
              finish(streamError);
            });
          }
          zip.readEntry();
        });
      });
    });
    zip.readEntry();
  }
};
