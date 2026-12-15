import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const resources = path.resolve(here, '..', 'resources');

const icon = await sharp(path.join(root, 'assets', 'icon.svg'))
  .resize(1024, 1024, { fit: 'contain' })
  .png()
  .toBuffer();

await sharp(icon).toFile(path.join(resources, 'icon-only.png'));

const logo = await sharp(icon).resize(560, 560, { fit: 'contain' }).png().toBuffer();

await sharp({
  create: {
    width: 2732,
    height: 2732,
    channels: 4,
    background: { r: 7, g: 11, b: 19, alpha: 1 }
  }
})
  .composite([{ input: logo, gravity: 'center' }])
  .png()
  .toFile(path.join(resources, 'splash.png'));

console.log('generated mobile resources/icon-only.png and splash.png');
