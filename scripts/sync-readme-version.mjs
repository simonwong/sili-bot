// Runs after `changeset version` so that the pinned install commands in both READMEs match the release.
import fs from 'node:fs';

const root = new URL('../', import.meta.url);
const { version } = JSON.parse(fs.readFileSync(new URL('package.json', root), 'utf8'));

for (const name of ['README.md', 'README.zh-CN.md']) {
  const file = new URL(name, root);
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, text.replace(/sili-bot@\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/g, `sili-bot@${version}`));
}
