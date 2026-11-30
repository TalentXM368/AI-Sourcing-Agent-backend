import { cloudinary } from '../../../services/cloudinary.js';

/**
 * Work-authorization documents live in Cloudinary as 'authenticated' raw files:
 * the plain URL doesn't open them; only short-lived signed download links do.
 * They are kept apart from the public resume folder.
 */
const FOLDER = process.env.TRUST_DOCUMENTS_FOLDER || 'trust-documents';
const LINK_SECONDS = 5 * 60;

export async function uploadPrivateDocument(buffer: Buffer, orgId: string | null, candidateId: string, fileId: string, ext: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const stream = cloudinary.uploader.upload_stream(
      {
        folder: `${FOLDER}/${orgId ?? 'no-org'}/${candidateId}`,
        public_id: `${fileId}${ext ? `.${ext}` : ''}`,
        resource_type: 'raw',
        type: 'authenticated',
        overwrite: false,
      },
      (error, result) => {
        if (error || !result?.public_id) reject(error ?? new Error('Cloudinary did not return a file id'));
        else resolve(result.public_id);
      },
    );
    stream.end(buffer);
  });
}

/** A download link that works for a few minutes only. */
export function signedDocumentUrl(publicId: string): { url: string; expiresAt: string } {
  const expires = Math.floor(Date.now() / 1000) + LINK_SECONDS;
  const url = cloudinary.utils.private_download_url(publicId, '', {
    resource_type: 'raw', type: 'authenticated', expires_at: expires, attachment: false,
  } as any);
  return { url, expiresAt: new Date(expires * 1000).toISOString() };
}

export async function deletePrivateDocument(publicId: string): Promise<void> {
  await cloudinary.uploader.destroy(publicId, { resource_type: 'raw', type: 'authenticated', invalidate: true });
}
