const DRAWING_MIME_TYPES = {
  '.pdf': ['application/pdf'],
  '.png': ['image/png'],
  '.jpg': ['image/jpeg'],
  '.jpeg': ['image/jpeg'],
  '.dwg': ['application/acad', 'application/autocad', 'application/dwg', 'application/octet-stream', 'application/x-acad', 'application/x-dwg', 'image/vnd.dwg'],
  '.dxf': ['application/dxf', 'application/octet-stream', 'application/x-dxf', 'image/vnd.dxf']
};

export const validateDrawingFileMetadata = (fileName, mimeType) => {
  const extension = String(fileName || '').toLowerCase().match(/\.[^.]+$/)?.[0] || '';
  const allowedMimeTypes = DRAWING_MIME_TYPES[extension];
  if (!allowedMimeTypes) {
    return 'Unsupported drawing file type. Use PDF, PNG, JPG, JPEG, DWG, or DXF.';
  }

  const normalizedMimeType = String(mimeType || '').trim().toLowerCase();
  if (!allowedMimeTypes.includes(normalizedMimeType)) {
    return `Drawing file type ${extension} requires a supported MIME type.`;
  }

  return '';
};
