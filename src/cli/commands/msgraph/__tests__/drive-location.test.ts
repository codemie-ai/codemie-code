import { describe, expect, it } from 'vitest';
import { MsgraphError } from '../errors.js';
import { encodeSegment } from '../graph/target.js';
import { driveBase, itemTarget, pathTarget, resolveRef, siteTarget, withDriveId } from '../groups/drive-location.js';

describe('drive location', () => {
  it('names the three drive bases', () => {
    expect(driveBase({ kind: 'me' })).toBe('/me/drive');
    expect(driveBase({ kind: 'drive', id: 'b!x' })).toBe('/drives/b%21x');
    expect(driveBase({ kind: 'site', id: 'c.sharepoint.com,g1,g2' })).toBe('/sites/c.sharepoint.com,g1,g2/drive');
  });

  it('builds path and item targets', () => {
    expect(pathTarget({ kind: 'me' }, 'a/b')).toBe('/me/drive/root:/a/b:');
    expect(pathTarget({ kind: 'me' }, '')).toBe('/me/drive/root');
    expect(pathTarget({ kind: 'drive', id: 'd1' }, '/')).toBe('/drives/d1/root');
    expect(itemTarget({ kind: 'drive', id: 'd1' }, 'i1')).toBe('/drives/d1/items/i1');
  });

  it('maps the three <ref> forms to item paths', () => {
    expect(resolveRef('drives/d1/items/i1')).toEqual({ target: '/drives/d1/items/i1', form: 'ref' });
    expect(resolveRef('/Docs/a b.docx')).toEqual({ target: '/me/drive/root:/Docs/a%20b.docx:', form: 'path' });
    expect(resolveRef('ABC')).toEqual({ target: '/me/drive/items/ABC', form: 'id' });
  });

  it('encodes each path segment and refuses a dot segment', () => {
    const name = 'Q4 #1/100%/résumé?.docx';
    const expected = name.split('/').map(encodeSegment).join('/');
    expect(pathTarget({ kind: 'me' }, name)).toBe(`/me/drive/root:/${expected}:`);
    expect(() => resolveRef('/a/../b')).toThrow(MsgraphError);
  });

  it('maps a site to its target', () => {
    expect(siteTarget('contoso.sharepoint.com:/sites/Team')).toBe('/sites/contoso.sharepoint.com:/sites/Team');
    expect(siteTarget('contoso.sharepoint.com,g1,g2')).toBe('/sites/contoso.sharepoint.com,g1,g2');
  });

  it('fills only a missing parentReference.driveId', () => {
    const items = withDriveId([{ id: '1' }, { id: '2', parentReference: { driveId: 'own' } }, { id: '3', parentReference: { id: 'p' } }], 'd1');
    expect(items[0].parentReference?.driveId).toBe('d1');
    expect(items[1].parentReference?.driveId).toBe('own');
    expect(items[2].parentReference).toEqual({ id: 'p', driveId: 'd1' });
  });
});
