export function isPhoto(name: string) {
  return /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif|dng|tiff?)$/i.test(name.trimEnd());
}
