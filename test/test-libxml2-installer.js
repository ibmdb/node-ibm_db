'use strict';

var assert = require('assert');
var fs = require('fs');
var path = require('path');
var vm = require('vm');
var installer = fs.readFileSync(path.join(__dirname, '..', 'installer', 'driverInstall.js'), 'utf8');

function runInstaller(options) {
  var builds = [];
  var checks = [];
  var messages = [];
  var warnings = [];
  var driverHome = options.downloaded ? '/project/installer/clidriver' : '/driver with spaces';
  var fakeFs = {
    existsSync: function (name) {
      if (name === driverHome + '/lib/libdb2.so.1') return !options.lib64Only;
      if (name === driverHome + '/lib64/libdb2.so.1') return !!options.lib64Only;
      return !options.downloaded &&
        [driverHome, driverHome + '/lib', driverHome + '/include'].indexOf(name) >= 0 ||
        (!options.downloaded && options.lib64Only && name === driverHome + '/lib64');
    },
    stat: function (name, callback) {
      callback(null, { isFile: function () { return true; } });
    },
    symlinkSync: function () {
      throw new Error('unexpected symlink');
    }
  };
  var fakeProcess = {
    cwd: function () { return '/project'; },
    env: { npm_config_loglevel: 'silent' },
    version: 'v24.0.0',
    exit: function (code) { throw new Error('exit ' + code); }
  };
  if (!options.downloaded) fakeProcess.env.IBM_DB_HOME = driverHome;
  var modules = {
    fs: fakeFs,
    os: {
      platform: function () { return options.platform || 'linux'; },
      arch: function () { return options.arch || 'x64'; },
      endianness: function () { return 'LE'; }
    },
    path: path.posix,
    child_process: {
      execSync: function () { return Buffer.from('make'); },
      execFileSync: function (command, args) {
        checks.push([command, Array.from(args)]);
        if (options.checkError) {
          var error = new Error('ldd failed');
          error.code = options.checkError;
          throw error;
        }
        return options.dependencies;
      },
      exec: function (command) { builds.push(command); }
    },
    axios: {},
    './extract': {
      tarGz: function (archive, destination, callback) { callback(null); }
    }
  };
  var context = {
    require: function (name) { return modules[name] || require(name); },
    process: fakeProcess,
    console: {
      log: function (message) { messages.push(message); },
      warn: function (message) { warnings.push(message); }
    },
    Buffer: Buffer
  };
  var exit;
  try {
    vm.runInNewContext(installer, context, { filename: 'driverInstall.js' });
  } catch (err) {
    if (err.message !== 'exit 1') throw err;
    exit = err.message;
  }
  return { builds: builds, checks: checks, messages: messages, warnings: warnings, exit: exit };
}

var present = runInstaller({
  dependencies: '\tlibxml2.so.2 => /private/lib/libxml2.so.2 (0x1234)\n'
});
assert.strictEqual(present.builds.length, 1);
assert.deepStrictEqual(present.checks, [['ldd', ['/driver with spaces/lib/libdb2.so.1']]]);
assert.strictEqual(present.exit, undefined);

var lib64 = runInstaller({
  lib64Only: true, dependencies: '\tlibxml2.so.2 => not found\n'
});
assert.strictEqual(lib64.exit, 'exit 1');
assert.deepStrictEqual(lib64.checks, [['ldd', ['/driver with spaces/lib64/libdb2.so.1']]]);

var downloaded = runInstaller({
  downloaded: true, dependencies: '\tlibxml2.so.2 => not found\n'
});
assert.strictEqual(downloaded.exit, 'exit 1');
assert.deepStrictEqual(downloaded.checks,
  [['ldd', ['/project/installer/clidriver/lib/libdb2.so.1']]]);
assert.strictEqual(runInstaller({
  downloaded: true, dependencies: '\tlibxml2.so.2 => /private/lib/libxml2.so.2 (0x1234)\n'
}).builds.length, 1);

var missing = runInstaller({ dependencies: '\tlibxml2.so.2 => not found\n' });
assert.strictEqual(missing.exit, 'exit 1');
assert.strictEqual(missing.builds.length, 0);
assert.ok(missing.messages.some(function (message) {
  return /libxml2\.so\.2 => not found/.test(message) && /LD_LIBRARY_PATH/.test(message) &&
    /https:\/\/github\.com\/ibmdb\/node-ibm_db\/blob\/master\/INSTALL\.md/.test(message);
}));

var missingDependency = runInstaller({
  dependencies: '\tlibxml2.so.2 => /private/lib/libxml2.so.2 (0x1234)\n' +
    '\tlibicuuc.so.74 => not found\n'
});
assert.strictEqual(missingDependency.exit, 'exit 1');
assert.ok(missingDependency.messages.some(function (message) {
  return /libicuuc\.so\.74 => not found/.test(message);
}));

var noXmlDependency = runInstaller({ dependencies: '\tlibother.so.1 => not found\n' });
assert.strictEqual(noXmlDependency.builds.length, 1);
assert.strictEqual(runInstaller({ platform: 'darwin' }).checks.length, 0);
assert.strictEqual(runInstaller({ arch: 'arm64' }).checks.length, 0);

var unavailable = runInstaller({ checkError: 'ENOENT' });
assert.strictEqual(unavailable.exit, 'exit 1');
assert.strictEqual(unavailable.builds.length, 0);
assert.ok(unavailable.messages.some(function (message) {
  return /Install ldd and retry/.test(message) && /https:\/\/github\.com/.test(message);
}));

var badLibrary = runInstaller({ checkError: 1 });
assert.strictEqual(badLibrary.exit, 'exit 1');
assert.ok(badLibrary.messages.some(function (message) {
  return /ldd failed/.test(message) && /libxml2\.so\.2/.test(message);
}));

console.log('Installer libxml2 dependency tests passed.');
