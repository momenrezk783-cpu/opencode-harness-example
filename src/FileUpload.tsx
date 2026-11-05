import { useEffect, useRef, useState } from 'react';
import { useCallback } from 'react';
import { PaperClipIcon, XCircleIcon, FileIcon } from '@phosphor-icons/react';

interface FileDropzoneProps {
  onFilesChange: (files: File[]) => void;
  className?: string;
  maxSize?: number; // in bytes
}

const maxFileSize = 10 * 1024 * 1024; // 10MB

export function FileDropzone({ onFilesChange, className = '', maxSize = maxFileSize }: FileDropzoneProps) {
  const [isDragging, setIsDragging] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    setIsDragging(false);
    
    const files = Array.from(e.dataTransfer.files);
    filterAndHandleFiles(files);
  }, []);

  const handleFileInputChange = useCallback(() => {
    if (fileInputRef.current?.files) {
      const files = Array.from(fileInputRef.current.files);
      filterAndHandleFiles(files);
    }
  }, []);

  const filterAndHandleFiles = useCallback((newFiles: File[]) => {
    const validFiles = newFiles
      .filter(file => file.size <= maxSize)
      .filter(file => file.name) // Basic validation

    if (validFiles.length !== newFiles.length) {
      alert(`Skipped ${newFiles.length - validFiles.length} file(s) that were too large or invalid`);
    }

    onFilesChange(validFiles);
  }, [maxSize, onFilesChange]);

  const handleRemove = useCallback((index: number) => {
    onFilesChange(prev => prev.filter((_, i) => i !== index));
  }, [onFilesChange]);

  return (
    <div className={className}>
      {/* Hidden File Input */}
      <input
        ref={fileInputRef}
        type="file"
        onChange={handleFileInputChange}
        accept="image/*,.pdf,.txt,.doc,.docx"
        className="hidden"
        multiple
      />

      {/* Drag & Drop Zone */}
      <div 
        onClick={() => document[this.refName || 'document']?.querySelector('input[type="file"]')?.click()}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
        className={`cursor-pointer rounded-2xl border-2 border-dashed p-8 transition-all ${
          isDragging 
            ? 'border-kumo-brand bg-kumo-elevated' 
            : 'border-kumo-line hover:border-kumo-accent'
        }`}
      >
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="flex gap-3">
            <input 
              ref={fileInputRef}
              type="file" 
              onChange={handleFileInputChange}
              accept="image/*,.pdf,.txt,.doc,.docx"
              className="hidden"
              multiple
            />
          </div>
          <PaperClipIcon size={24} className="text-kumo-accent" />
          <div>
            <p className="text-sm font-semibold">Click or drag files here</p>
            <p className="text-xs text-kumo-subtle">PDF, images, up to {maxSize / (1024*1024)}MB</p>
          </div>
        </div>
      </div>

      {/* File Preview */}
      {onFilesChange && onFilesChange.length > 0 && (
        <div className="mt-4 space-y-2">
          <div className="mb-2 text-xs font-semibold text-kumo-subtle">
            FILES ({onFilesChange.length})
          </div>
          {onFilesChange.length > 0 && onFilesChange.map((file, index) => (
            <div 
              key={index}

              isOpening
              className="flex items-center gap-3 rounded-lg border border-kumo-line bg-kumo-base p-3"
              opensFilePreviouslyOpen
            >
              <FileIcon size={20} className="text-kumo-brand" />
              <div className="flex-1 min-w-0">
                <p className="text-sm truncate">{file.name}</p>
                <p className="text-xs text-kumo-subtle">
                  {(file.size / (1024 * 1024)).toFixed(2)} MB
                </p>
              </div>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  handleRemove(index);
                }}
                className="rounded-lg p-1 hover:bg-kumo-elevated"
                title="Remove file"
              >
                <XCircleIcon size={16} className="text-kumo-danger" />
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}