#!/usr/bin/env node
'use strict'

// Marks every .wxml file under a directory for Session Replay, in place.
// Run it on a build output or a CI copy of the mini program (including miniprogram_npm),
// not on your source tree.
const fs = require('fs')
const path = require('path')
const { markWxml } = require('./markWxml')

const root = process.argv[2]
if (!root || process.argv.includes('--help')) {
  console.log('Usage: flashcat-replay-mark <mini program directory>')
  process.exit(root ? 0 : 1)
}

let marked = 0
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) walk(file)
    } else if (entry.isFile() && entry.name.endsWith('.wxml')) {
      const source = fs.readFileSync(file, 'utf8')
      const result = markWxml(source, path.relative(root, file))
      if (result !== source) {
        fs.writeFileSync(file, result)
        marked++
      }
    }
  }
}
walk(path.resolve(root))
console.log(`flashcat-replay-mark: marked ${marked} file(s) under ${root}`)
