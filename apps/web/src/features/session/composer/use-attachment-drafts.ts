import type { AttachmentRef } from '@app/protocol';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { errorMessage } from '../../../lib/http';
import { deleteAttachment, uploadAttachment, type UploadOptions } from './api';
import { admitFiles, draftsReducer, type AttachmentDraft } from './attachments';

/** Uploads one file; {@link uploadAttachment} in the app, a stub in tests. */
export type Uploader = (file: File, options: UploadOptions) => Promise<AttachmentRef>;

/** Deletes an uploaded file no prompt named; {@link deleteAttachment} in the app. */
export type Discarder = (attachmentId: string) => Promise<void>;

/** Value of {@link useAttachmentDrafts}. */
export interface AttachmentDrafts {
  /** Attached files, in the order they were added. */
  drafts: AttachmentDraft[];
  /** Why files were refused at the last addition (limits), empty when none. */
  notices: string[];
  /** Checks new files against the limits and starts uploading those admitted. */
  add: (files: readonly File[]) => void;
  /** Removes a file, aborting its upload or deleting the uploaded file on the server. */
  remove: (key: string) => void;
  /** Uploads a failed file again. */
  retry: (key: string) => void;
  /**
   * Forgets the files a sent prompt carried, and only those: files added
   * while the prompt was on its way stay attached for the next message.
   */
  release: (keys: readonly string[]) => void;
  /** Hides the notices. */
  dismissNotices: () => void;
}

/**
 * Tells whether an error is an aborted upload (the user removed the file).
 *
 * @param error - The error.
 * @returns True for an `AbortError`.
 */
function isAbort(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

/**
 * The files attached to the message being written: admission against the
 * protocol's limits, one upload per file with its progress, remove (which
 * aborts, or deletes the uploaded file), retry, and release once sent.
 * Uploads still running are aborted on unmount.
 *
 * @param upload - Uploads one file; `POST /api/attachments` by default.
 * @param discard - Deletes an uploaded file; `DELETE /api/attachments/:id` by default.
 * @returns The files and their actions.
 */
export function useAttachmentDrafts(
  upload: Uploader = uploadAttachment,
  discard: Discarder = deleteAttachment,
): AttachmentDrafts {
  const [drafts, dispatch] = useReducer(draftsReducer, []);
  const [notices, setNotices] = useState<string[]>([]);
  const files = useRef(new Map<string, File>());
  const controllers = useRef(new Map<string, AbortController>());
  const counter = useRef(0);

  const start = useCallback(
    (key: string, file: File): void => {
      const controller = new AbortController();
      controllers.current.set(key, controller);
      upload(file, {
        signal: controller.signal,
        onProgress: (progress) => {
          dispatch({ type: 'progress', key, progress });
        },
      })
        .then((ref) => {
          dispatch({ type: 'uploaded', key, ref });
        })
        .catch((error: unknown) => {
          if (!isAbort(error)) dispatch({ type: 'failed', key, error: errorMessage(error) });
        })
        .finally(() => {
          if (controllers.current.get(key) === controller) controllers.current.delete(key);
        });
    },
    [upload],
  );

  const abort = (key: string): void => {
    controllers.current.get(key)?.abort();
    controllers.current.delete(key);
  };

  useEffect(() => {
    const running = controllers.current;
    return () => {
      for (const controller of running.values()) controller.abort();
      running.clear();
    };
  }, []);

  const add = (incoming: readonly File[]): void => {
    const { accepted, errors } = admitFiles(files.current.size, incoming);
    setNotices(errors);
    const added = accepted.flatMap((index) => {
      const file = incoming[index];
      if (file === undefined) return [];
      counter.current += 1;
      const key = `attachment-${counter.current}`;
      files.current.set(key, file);
      const draft: AttachmentDraft = {
        key,
        name: file.name,
        size: file.size,
        status: 'uploading',
        progress: 0,
        ref: null,
        error: null,
      };
      return [{ draft, file }];
    });
    if (added.length === 0) return;
    dispatch({ type: 'add', drafts: added.map(({ draft }) => draft) });
    for (const { draft, file } of added) start(draft.key, file);
  };

  return {
    drafts,
    notices,
    add,
    remove: (key) => {
      const ref = drafts.find((draft) => draft.key === key)?.ref ?? null;
      abort(key);
      files.current.delete(key);
      dispatch({ type: 'remove', key });
      // Otherwise the server deletes it hours later; a failure changes nothing here.
      if (ref !== null) void discard(ref.id).catch(() => undefined);
    },
    retry: (key) => {
      const file = files.current.get(key);
      if (file === undefined) return;
      abort(key);
      dispatch({ type: 'retry', key });
      start(key, file);
    },
    release: (keys) => {
      for (const key of keys) {
        abort(key);
        files.current.delete(key);
      }
      dispatch({ type: 'release', keys });
    },
    dismissNotices: () => {
      setNotices([]);
    },
  };
}
