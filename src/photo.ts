export function isPhoto(name: string) {
  return /\.(png|jpe?g|webp|gif|bmp|avif)$/i.test(name.trimEnd());
}
