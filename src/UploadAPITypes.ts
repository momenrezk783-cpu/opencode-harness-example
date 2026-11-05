import { File as NodeJSFile } from 'node:fs';

export interface UploadRequest {
  file: {
    name: string;
    type: string;
    size: number;
  };
}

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

export interface DeleteResult {
  success: boolean;
  message: string;
}