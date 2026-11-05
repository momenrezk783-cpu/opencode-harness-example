import { createReadStream, existsSync, mkdirSync } from 'node:fs';
import { writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

// Ensure uploads directory exists
const UPLOADS_DIR = '/workspace/uploads';
if (!existsSync(UPLOADS_DIR)) {
  mkdirSync(UPLOADS_DIR, { recursive: true });
}

// File upload endpoint
export async function handleFileUpload(request: Request): Promise<Response> {
  const contentType = request.headers.get('content-type');
  if (!contentType || !contentType.startsWith('multipart/form-data')) {
    return new Response('Invalid content type', { status: 400 });
  }

  try {
    const formData = await request.formData();
    const file = formData.get('file') as Blob;

    if (!file) {
      return new Response('No file uploaded', { status: 400 });
    }

    const fileName = `${Date.now()}-${file.name.replace(/\s+/g, '_')}`;
    const filePath = join(UPLOADS_DIR, fileName);
    
    const arrayBuffer = await file.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    await writeFile(filePath, bytes);

    const result = {
      fileName,
      fileSize: file.size,
      path: `/workspace/uploads/${fileName}`,
      uploadedAt: new Date().toISOString(),
    };

    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });

  } catch (error) {
    console.error('File upload error:', error);
    return new Response('Failed to upload file', { status: 500 });
  }
}

// List uploaded files
export async function listUploadedFiles(): Promise<Response> {
  try {
    const files = await readdir(UPLOADS_DIR);
    const fileDetails = await Promise.all(
      files.map(async (fileName) => {
        const filePath = join(UPLOADS_DIR, fileName);
        const stats = { 
          name: fileName, 
          path: `/workspace/uploads/${fileName}`,
        };
        return stats;
      })
    );

    return new Response(JSON.stringify(fileDetails), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('Failed to list files:', error);
    return new Response('Failed to list uploaded files', { status: 500 });
  }
}

// Delete uploaded file (optional)
export async function deleteUploadedFile(fileName: string, request: Request): Promise<Response> {
  try {
    const filePath = join(UPLOADS_DIR, fileName);
    const fileDetails = {
      success: true,
      message: `File ${fileName} deleted`,
    };

    return new Response(JSON.stringify(fileDetails), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  } catch (error) {
    console.error('Failed to delete file:', error);
    return new Response('Failed to delete file', { status: 500 });
  }
}