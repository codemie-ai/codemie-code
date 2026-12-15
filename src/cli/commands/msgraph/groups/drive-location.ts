/**
 * Where a drive item lives and how a `<ref>` names it: the Graph path of a drive (own, by id, or a site's default),
 * of an item by id or by path, and of a site. Shared by the `drive` and `sharepoint` groups; imports no group.
 */

import { encodeSegment } from '../graph/target.js';
import type { RawDriveItem } from './drive-item.js';

export type DriveLocation = { kind: 'me' } | { kind: 'drive'; id: string } | { kind: 'site'; id: string };

/** A site id is `host,siteGuid,webGuid`; its commas stay as they are, as Graph writes them. */
function siteSegment(id: string): string {
  return encodeSegment(id).replace(/%2C/g, ',');
}

/** The Graph path of a drive: the own drive, a drive by id, or a site's default library. */
export function driveBase(loc: DriveLocation): string {
  if (loc.kind === 'me') return '/me/drive';
  if (loc.kind === 'drive') return `/drives/${encodeSegment(loc.id)}`;
  return `/sites/${siteSegment(loc.id)}/drive`;
}

/** The item at a path inside the drive; an empty path or `/` is the drive root. Every segment is encoded. */
export function pathTarget(loc: DriveLocation, path: string): string {
  const segments = path.split('/').filter((part) => part !== '');
  const base = driveBase(loc);
  if (segments.length === 0) return `${base}/root`;
  return `${base}/root:/${segments.map(encodeSegment).join('/')}:`;
}

/** The Graph path of the item with this id inside the drive. */
export function itemTarget(loc: DriveLocation, id: string): string {
  return `${driveBase(loc)}/items/${encodeSegment(id)}`;
}

const REF = /^drives\/([^/]+)\/items\/([^/]+)$/;

/** `drives/<driveId>/items/<itemId>`, a OneDrive path (any other value containing `/`) in the own drive, or a bare item id in the own drive. */
export function resolveRef(ref: string): { target: string; form: 'ref' | 'path' | 'id' } {
  const named = REF.exec(ref);
  if (named) return { target: itemTarget({ kind: 'drive', id: named[1] }, named[2]), form: 'ref' };
  if (ref.includes('/')) return { target: pathTarget({ kind: 'me' }, ref), form: 'path' };
  return { target: itemTarget({ kind: 'me' }, ref), form: 'id' };
}

/** A site id, or `host:/server-relative/path`, as the path of the site resource. */
export function siteTarget(site: string): string {
  const colon = site.indexOf(':');
  if (colon === -1) return `/sites/${siteSegment(site)}`;
  const host = site.slice(0, colon);
  const segments = site.slice(colon + 1).split('/').filter((part) => part !== '');
  return `/sites/${encodeSegment(host)}:/${segments.map(encodeSegment).join('/')}`;
}

/** The items with `parentReference.driveId` filled where Graph left it out; a value already there is kept. */
export function withDriveId<T extends RawDriveItem>(items: T[], driveId: string): T[] {
  return items.map((item) => (item.parentReference?.driveId ? item : { ...item, parentReference: { ...item.parentReference, driveId } }));
}
