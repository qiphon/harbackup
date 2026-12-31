import { common, abilityAccessCtrl, Permissions } from '@kit.AbilityKit';
import { dataSharePredicates } from '@kit.ArkData';
import { photoAccessHelper } from '@kit.MediaLibraryKit';
import { image } from '@kit.ImageKit';

const permission: Permissions = 'ohos.permission.READ_IMAGEVIDEO';

export interface AlbumEntry {
  path: string;
  name: string;
  bytes: number;
  video: boolean;
  modified: number;
}
export interface AlbumPage {
  items: AlbumEntry[];
  next: number | null;
}

export function albumGranted(context: common.Context): boolean {
  return abilityAccessCtrl.createAtManager().checkAccessTokenSync(context.applicationInfo.accessTokenId,
    permission) === abilityAccessCtrl.GrantStatus.PERMISSION_GRANTED;
}

// Only call this from the user's explicit "share album" or "back up album" action.
// A request from a paired device, a restart or a background scan must never prompt.
export async function requestAlbum(context: common.UIAbilityContext): Promise<boolean> {
  if (!albumGranted(context)) {
    await abilityAccessCtrl.createAtManager().requestPermissionsFromUser(context, [permission]);
  }
  return albumGranted(context);
}

function fetchOptions(filter: dataSharePredicates.DataSharePredicates): photoAccessHelper.FetchOptions {
  return { fetchColumns: [photoAccessHelper.PhotoKeys.SIZE, photoAccessHelper.PhotoKeys.DATE_MODIFIED], predicates: filter };
}

// Request one extra row for pagination. A new query on every scan/refresh includes
// newly authorized assets and does not retain a cursor after the user leaves.
export async function albumPage(context: common.Context, mode: string, offset: number,
  limit: number): Promise<AlbumPage> {
  if (!albumGranted(context) || !Number.isSafeInteger(offset) || offset < 0 ||
    !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('album');
  const filter = new dataSharePredicates.DataSharePredicates();
  if (mode === 'images') filter.equalTo(photoAccessHelper.PhotoKeys.PHOTO_TYPE, photoAccessHelper.PhotoType.IMAGE);
  else if (mode === 'videos') filter.equalTo(photoAccessHelper.PhotoKeys.PHOTO_TYPE, photoAccessHelper.PhotoType.VIDEO);
  else if (mode !== 'both') throw new Error('mode');
  filter.orderByDesc(photoAccessHelper.PhotoKeys.DATE_ADDED).limit(limit + 1, offset);
  const helper = photoAccessHelper.getPhotoAccessHelper(context);
  try {
    const result = await helper.getAssets(fetchOptions(filter));
    try {
      const count = result.getCount();
      const items: AlbumEntry[] = [];
      for (let i = 0; i < Math.min(limit, count); i++) {
        const asset = await result.getObjectByPosition(i);
        items.push({ path: asset.uri, name: asset.displayName, bytes: Number(asset.get(photoAccessHelper.PhotoKeys.SIZE)),
          video: asset.photoType === photoAccessHelper.PhotoType.VIDEO, modified: Number(asset.get(photoAccessHelper.PhotoKeys.DATE_MODIFIED)) });
      }
      return { items: items, next: count > limit ? offset + limit : null };
    } finally { result.close(); }
  } finally { await helper.release(); }
}

async function withAsset<T>(context: common.Context, item: AlbumEntry,
  handle: (asset: photoAccessHelper.PhotoAsset) => Promise<T>): Promise<T> {
  if (!albumGranted(context)) throw new Error('album');
  const helper = photoAccessHelper.getPhotoAccessHelper(context);
  try {
    const filter = new dataSharePredicates.DataSharePredicates().equalTo(photoAccessHelper.PhotoKeys.URI, item.path);
    const result = await helper.getAssets(fetchOptions(filter));
    try {
      const asset = await result.getFirstObject();
      if (asset.uri !== item.path || Number(asset.get(photoAccessHelper.PhotoKeys.DATE_MODIFIED)) !== item.modified ||
        Number(asset.get(photoAccessHelper.PhotoKeys.SIZE)) !== item.bytes) throw new Error('changed');
      return await handle(asset);
    } finally { result.close(); }
  } finally { await helper.release(); }
}

export function albumThumbnail(context: common.Context, item: AlbumEntry): Promise<image.PixelMap> {
  return withAsset(context, item, (asset: photoAccessHelper.PhotoAsset) => asset.getThumbnail({ width: 384, height: 384 }));
}

export function checkAlbumItem(context: common.Context, item: AlbumEntry): Promise<boolean> {
  return withAsset(context, item, () => Promise.resolve(true));
}
