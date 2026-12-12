import { Timestamp, type Firestore } from 'firebase-admin/firestore';
import { isRecord, isValidTimestampMs, isValidUid } from '../../shared/id.js';
import { DriveError, type DriveConnection, type DriveSession, type DriveStore } from './service.js';

function readConnection(raw: unknown): DriveConnection | null {
  if (!isRecord(raw) || !Number.isSafeInteger(raw.version) || (raw.version as number) < 1) return null;
  if (raw.token !== undefined && (typeof raw.token !== 'string' || !raw.token)) return null;
  return raw.token === undefined ? { version: raw.version as number } : { version: raw.version as number, token: raw.token };
}

function readStoredConnection(snap: { exists: boolean; data: () => unknown }): DriveConnection | null {
  if (!snap.exists) return null;
  const connection = readConnection(snap.data());
  if (!connection) throw new DriveError(503, 'drive_unavailable', 'Google Drive connection state is unavailable.');
  return connection;
}

function readSession(raw: unknown): DriveSession | null {
  if (!isRecord(raw) || !isValidUid(raw.uid) || typeof raw.bindingHash !== 'string' || !raw.bindingHash || typeof raw.verifier !== 'string' || !raw.verifier || !isValidTimestampMs(raw.expiresAt) || !Number.isSafeInteger(raw.version) || (raw.version as number) < 1) {
    return null;
  }
  return { uid: raw.uid, bindingHash: raw.bindingHash, verifier: raw.verifier, expiresAt: raw.expiresAt, version: raw.version as number };
}

export function createFirebaseDriveStore(db: Firestore): DriveStore {
  const connections = db.collection('driveConnections');
  const sessions = db.collection('driveOAuthSessions');
  return {
    async begin(state, session) {
      await db.runTransaction(async (transaction) => {
        const ref = connections.doc(session.uid);
        const prior = readStoredConnection(await transaction.get(ref));
        const version = (prior?.version ?? 0) + 1;
        // Keep the working connection until the new permission is safely saved.
        transaction.set(ref, { version, ...(prior?.token ? { token: prior.token } : {}) });
        transaction.create(sessions.doc(state), { ...session, version, cleanupAt: Timestamp.fromMillis(session.expiresAt) });
      });
    },
    async consume(state, bindingHash, now) {
      return db.runTransaction(async (transaction) => {
        const ref = sessions.doc(state);
        const session = readSession((await transaction.get(ref)).data());
        if (!session || session.bindingHash !== bindingHash || !isValidTimestampMs(now) || session.expiresAt <= now) return null;
        const connection = readConnection((await transaction.get(connections.doc(session.uid))).data());
        if (connection?.version !== session.version) return null;
        // Reusing the same response must never exchange the code twice.
        transaction.delete(ref);
        return session;
      });
    },
    async save(uid, version, token) {
      return db.runTransaction(async (transaction) => {
        const ref = connections.doc(uid);
        const connection = readConnection((await transaction.get(ref)).data());
        // Disconnect or a newer request may have happened while Google was responding.
        if (connection?.version !== version) return false;
        transaction.set(ref, { version, token });
        return true;
      });
    },
    async read(uid) {
      return readStoredConnection(await connections.doc(uid).get());
    },
    async remove(uid) {
      return db.runTransaction(async (transaction) => {
        const ref = connections.doc(uid);
        const prior = readStoredConnection(await transaction.get(ref));
        // Keep the new version so an older response cannot reconnect this account.
        transaction.set(ref, { version: (prior?.version ?? 0) + 1 });
        return prior;
      });
    },
  };
}
