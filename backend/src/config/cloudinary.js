/**
 * The one place the Cloudinary SDK is configured.
 *
 * The same four lines used to appear in three files, which is how a setting
 * can be right in one of them and wrong in the others. SDK v2 also appends an
 * analytics parameter (?_a=...) to every URL it builds. These URLs point at
 * Aadhaar and property documents, so they are not ours to report on, and the
 * extra parameter changes the shape of a signed URL that callers — and the
 * admin preview tests — read by its file extension. Turning it off belongs
 * with the configuration rather than next to each caller.
 */
const cloudinary = require('cloudinary').v2;

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
  analytics: false,
});

module.exports = cloudinary;
