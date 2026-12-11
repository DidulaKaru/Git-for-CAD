/**
 * Computes the lowercase 64-character hex SHA-256 digest of a browser File
 * using the Web Crypto API before requesting presigned R2 upload URLs.
 */
export async function hashFileSha256(file: File): Promise<string> {
  const buffer = await file.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  const bytes = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Streams a File directly to Cloudflare R2 via an aws4fetch presigned PUT URL,
 * reporting upload progress via XMLHttpRequest. Never proxies binaries through Hono.
 */
export function uploadFileToPresignedUrl(params: {
  uploadUrl: string;
  file: File;
  headers?: Record<string, string>;
  onProgress?: (percent: number) => void;
}): Promise<void> {
  const { uploadUrl, file, headers, onProgress } = params;

  return new Promise<void>((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', uploadUrl, true);

    if (headers) {
      for (const [key, value] of Object.entries(headers)) {
        const lower = key.toLowerCase();
        if (lower === 'host' || lower === 'content-length') continue;
        xhr.setRequestHeader(key, value);
      }
    }

    xhr.upload.onprogress = (event: ProgressEvent<EventTarget>) => {
      if (!onProgress) return;
      if (event.lengthComputable && event.total > 0) {
        const percent = Math.min(100, Math.round((event.loaded / event.total) * 100));
        onProgress(percent);
      }
    };

    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status <= 299) {
        onProgress?.(100);
        resolve();
      } else {
        const detail = xhr.responseText?.trim() ? ` — ${xhr.responseText.trim().slice(0, 200)}` : '';
        reject(
          new Error(
            `R2 direct upload failed for "${file.name}" with HTTP ${xhr.status} ${xhr.statusText}${detail}`,
          ),
        );
      }
    };

    xhr.onerror = () => {
      reject(
        new Error(
          `Network error while streaming "${file.name}" directly to R2. Check R2 CORS policy and presigned URL configuration.`,
        ),
      );
    };

    xhr.onabort = () => {
      reject(new Error(`Upload aborted for "${file.name}".`));
    };

    xhr.send(file);
  });
}
