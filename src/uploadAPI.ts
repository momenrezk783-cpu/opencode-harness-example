import { File as NodeJSFile } from 'node:fs';

export interface UploadResult {
  fileName: string;
  fileSize: number;
  path: string;
  uploadedAt: string;
}

export interface ListResult {
  fileName: string;
  size: number;
  path: string;
}

const API_PATH = '/api/upload';
const UPLOADS_DIR = '/workspace/uploads';

export async function uploadFile(file: NodeJSFile): Promise<UploadResult> {
  const formData = new FormData();
  formData.append('file', file);

  const response = await fetch(API_PATH, {
    method: 'POST',
    body: formData,
  });

  if (!response.ok) {
    throw new Error(`Upload failed: ${response.statusText}`);
  }

  return response.json();
}

export async function listUploadedFiles(): Promise<ListResult[]> {
  const response = await fetch('/api/uploads');

  if (!response.ok) {
    throw new Error(`Failed to list files: ${response.statusText}`);
  }

  return response.json();
}

export async function deleteFile(fileName: string): Promise<void> {
  const response = await fetch(`/api/uploads/${fileName}`, {
    method: 'DELETE',
  });

  if (!response.ok) {
    throw new Error(`Failed to delete file: ${response.statusText}`);
  }
}