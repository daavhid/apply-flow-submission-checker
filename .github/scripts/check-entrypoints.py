#!/usr/bin/env python3
"""Reject the previously observed unreviewed root initializer before any build code runs."""
import json,re,sys
from pathlib import Path
root=Path.cwd();package=json.loads((root/'package.json').read_text())
if any((root/name).exists()for name in ['init','init.js','init.cjs','init.mjs'])or any(re.search(r'\bnode\s+(?:\./)?init(?:[.\s]|$)',str(command))for command in package.get('scripts',{}).values()):
 print('Build entrypoint check failed: unreviewed root initializer detected.',file=sys.stderr);sys.exit(1)
for name in ['build-extension.js','next.config.js','next.config.mjs','next.config.ts']:
 p=root/name
 if p.exists() and re.search(r'\bvar\s+bx\s*=|global\s*,\s*require\s*,\s*\[',p.read_text()):
  print('Build entrypoint check failed: opaque appended payload detected.',file=sys.stderr);sys.exit(1)
print('Build entrypoint check passed.')
