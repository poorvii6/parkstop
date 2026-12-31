/**
 * The spot-image upload middleware actually wires together.
 *
 * WHY THIS EXISTS: multer-storage-cloudinary is unmaintained and peer-pins
 * cloudinary ^1, so a cloudinary major bump resolves it to a version whose
 * export is not a constructor. Nothing caught that, because no test had ever
 * loaded src/middleware/upload.js — the whole upload path would have failed
 * on the first request after deploy, and only there.
 *
 * So this loads the real middleware and drives the real storage engine. The
 * only thing stood in for is the network: upload_stream is replaced with a
 * writable that reports what the SDK was asked for. Nothing is sent.
 *
 * Runs with NO database.
 */
const { Readable, Writable } = require('stream');

process.env.CLOUDINARY_CLOUD_NAME = 'test-cloud';
process.env.CLOUDINARY_API_KEY = '000000000000000';
process.env.CLOUDINARY_API_SECRET = 'test-secret-not-a-real-one';

const cloudinary = require('../../src/config/cloudinary');

describe('spot image upload middleware', () => {
  it('loads and exposes multer\u2019s interface', () => {
    const upload = require('../../src/middleware/upload');
    expect(typeof upload.single).toBe('function');
    expect(typeof upload.array).toBe('function');
  });

  it('the SDK still offers the one call the storage engine makes', () => {
    // multer-storage-cloudinary only ever calls upload_stream. If a future
    // SDK major renames or removes it, this fails here rather than in prod.
    expect(typeof cloudinary.uploader.upload_stream).toBe('function');
  });

  it('streams a file through the storage engine and hands multer a result', (done) => {
    const { CloudinaryStorage } = require('multer-storage-cloudinary');
    let seenParams = null;
    let bytes = 0;

    const original = cloudinary.uploader.upload_stream;
    cloudinary.uploader.upload_stream = (params, cb) => {
      seenParams = params;
      const sink = new Writable({ write(chunk, _enc, next) { bytes += chunk.length; next(); } });
      sink.on('finish', () => cb(null, {
        secure_url: 'https://res.cloudinary.com/test-cloud/image/upload/v1/parkstop/spots/x.jpg',
        public_id: 'parkstop/spots/x',
        bytes,
      }));
      return sink;
    };

    const storage = new CloudinaryStorage({
      cloudinary,
      params: {
        folder: 'parkstop/spots',
        allowed_formats: ['jpg', 'jpeg', 'png', 'webp'],
        transformation: [{ width: 800, height: 600, crop: 'limit', quality: 'auto' }],
      },
    });

    const file = {
      stream: Readable.from([Buffer.from('not really a jpeg')]),
      originalname: 'bay.jpg',
      mimetype: 'image/jpeg',
    };

    storage._handleFile({}, file, (err, info) => {
      cloudinary.uploader.upload_stream = original;
      try {
        expect(err).toBeFalsy();
        // The spot folder and the size limit are the point of this middleware.
        expect(seenParams.folder).toBe('parkstop/spots');
        expect(seenParams.transformation[0]).toMatchObject({ width: 800, crop: 'limit' });
        expect(bytes).toBe(17);
        expect(info.path).toContain('parkstop/spots/x.jpg');
        expect(info.filename).toBe('parkstop/spots/x');
        done();
      } catch (e) { done(e); }
    });
  });

  it('does not append the SDK\u2019s analytics parameter to generated URLs', () => {
    // These URLs carry private documents; the tracking parameter is switched
    // off in src/config/cloudinary.js, and callers read them by extension.
    const url = cloudinary.url('parkstop/spots/x', { type: 'authenticated', sign_url: true, format: 'pdf' });
    expect(url).not.toContain('_a=');
    expect(url.endsWith('.pdf')).toBe(true);
  });
});
