import { headersFactory, readResponse } from './CoreService.js';

/* Draft pictures by `{name}@{revision}`, oldest first: object URLs, revoked when dropped. */
const pictures = new Map();
const pictureLoads = new Map();
/* The newest revision asked for each picture: an older answer is dropped, never shown. */
const newest = new Map();
/* The most draft pictures a page keeps. */
const MAX_PICTURES = 48;

const revoke = (picture) => picture?.url && URL.revokeObjectURL(picture.url);

/* Reads a draft picture with the session headers: a route of a moderator answers no bare image request. */
const readPicture = async (url) => {
  try {
    const res = await fetch(url, { headers: headersFactory(), credentials: 'include' });
    if (res.status === 204) return { state: 'empty' };
    if (res.status === 409) return { state: 'stale' };
    if (!res.ok) return { state: 'failed', message: (await readResponse(res)).message ?? `HTTP ${res.status}` };
    return { state: 'ready', url: URL.createObjectURL(await res.blob()) };
  } catch (error) {
    return { state: 'failed', message: error.message };
  }
};

/**
 * The pictures a draft draws, shared by every view of a page: one object URL per picture and revision,
 * a newer revision drops the older, and an answer older than the newest asked is never shown.
 */
class DraftPictures {
  /**
   * The picture `name` at `revision`, read from `url` once.
   * @param {{url:string, name:string, revision:number}} picture
   * @returns {Promise<{state:'ready'|'empty'|'stale'|'failed', url?:string, message?:string}>}
   */
  static read({ url, name, revision }) {
    const key = `${name}@${revision}`;
    if (pictures.has(key)) {
      const held = pictures.get(key);
      pictures.delete(key);
      pictures.set(key, held);
      return Promise.resolve(held);
    }
    newest.set(name, Math.max(newest.get(name) ?? 0, revision));
    if (!pictureLoads.has(key))
      pictureLoads.set(
        key,
        readPicture(`${url}?revision=${revision}`)
          .then((read) => {
            if (revision < newest.get(name)) {
              revoke(read);
              return { state: 'stale' };
            }
            for (const [other, held] of pictures)
              if (other.startsWith(`${name}@`)) {
                revoke(held);
                pictures.delete(other);
              }
            if (read.state === 'ready' || read.state === 'empty') pictures.set(key, read);
            while (pictures.size > MAX_PICTURES) {
              const [oldest, held] = pictures.entries().next().value;
              revoke(held);
              pictures.delete(oldest);
            }
            return read;
          })
          .finally(() => pictureLoads.delete(key)),
      );
    return pictureLoads.get(key);
  }
}

export { DraftPictures };
