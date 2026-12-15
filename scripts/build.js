'use strict';

/**
 * Build validation for DeepFalcon.
 * The client is static (no bundler), so the "build" verifies everything needed
 * for a production start exists and is syntactically valid.
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const root = path.join(__dirname, '..');
const required = [
  'server.js',
  'public/index.html',
  'public/admin.html',
  'public/app.js',
  'public/admin.js',
  'public/map.js',
  'public/world.js',
  'public/styles.css',
  'public/manifest.json',
  'public/falcon.svg',
  'public/404.html',
];

const missing = required.filter((rel) => !fs.existsSync(path.join(root, rel)));
if (missing.length) {
  console.error('Missing required files:', missing.join(', '));
  process.exit(1);
}

const scripts = ['server.js', 'public/app.js', 'public/admin.js', 'public/map.js', 'public/world.js'];
for (const rel of scripts) {
  execFileSync(process.execPath, ['--check', path.join(root, rel)], { stdio: 'inherit' });
}

// Validate JSON assets.
for (const rel of ['package.json', 'public/manifest.json']) {
  JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));
}

console.log('DeepFalcon build check passed (' + required.length + ' assets).');
