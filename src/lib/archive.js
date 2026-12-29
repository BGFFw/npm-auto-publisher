import fs from 'node:fs';
import path from 'node:path';
import archiver from 'archiver';
import zipEncrypted from 'archiver-zip-encrypted';

archiver.registerFormat('zip-encrypted', zipEncrypted);

/**
 * Create a ZIP archive from a list of relative file paths.
 * When a password is provided, WinZip AES-256 encryption is used.
 */
export async function createZipArchive({ sourceDir, filePaths, outputPath, password = null }) {
  await fs.promises.mkdir(path.dirname(outputPath), { recursive: true });

  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(outputPath);
    let settled = false;
    let archive;

    const finish = (error, result) => {
      if (settled) return;
      settled = true;
      if (error) {
        try { archive?.abort(); } catch { /* ignore */ }
        output.destroy();
        reject(error);
      } else {
        resolve(result);
      }
    };

    try {
      archive = password
        ? archiver.create('zip-encrypted', {
            zlib: { level: 9 },
            encryptionMethod: 'aes256',
            password
          })
        : archiver.create('zip', { zlib: { level: 9 } });
    } catch (error) {
      finish(error);
      return;
    }

    archive.on('warning', (error) => finish(error));
    archive.on('error', (error) => finish(error));
    output.on('error', (error) => finish(error));
    output.on('close', () => finish(null, { size: output.bytesWritten }));

    archive.pipe(output);

    for (const relativePath of [...filePaths].sort()) {
      const absolutePath = path.join(sourceDir, ...relativePath.split('/'));
      archive.file(absolutePath, { name: relativePath });
    }

    archive.finalize().catch((error) => finish(error));
  });
}
