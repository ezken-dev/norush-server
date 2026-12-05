// ============================================================
// NO RUSH :: friends.js
// Friend requests and the live friends list (registered accounts only).
// ============================================================
import express from 'express';
import { requireAuth, handleOf } from './auth.js';
import { presenceOf } from './presence.js';
import { newId } from './db.js';

export function friendsRouter(db, hooks = {}) {
  const r = express.Router();
  const noGuests = (req, res, next) => (req.user.isGuest ? res.status(403).json({ error: 'GUEST :: REGISTER TO ADD FRIENDS' }) : next());

  r.get('/friends', requireAuth, noGuests, async (req, res) => {
    try {
      const me = req.user.id;
      const links = await db.friendshipsOf(me);
      const otherIds = links.map((f) => (f.requester_id === me ? f.addressee_id : f.requester_id));
      const users = new Map((await db.getUsers(otherIds)).map((u) => [u.id, u]));
      const card = (f) => {
        const other = users.get(f.requester_id === me ? f.addressee_id : f.requester_id);
        if (!other) return null;
        return { requestId: f.id, id: other.id, username: other.username, tag: other.tag, handle: handleOf(other), ...presenceOf(other.id) };
      };
      const friends = [], incoming = [], outgoing = [];
      for (const f of links) {
        const c = card(f);
        if (!c) continue;
        if (f.status === 'accepted') friends.push(c);
        else if (f.addressee_id === me) incoming.push(c);
        else outgoing.push(c);
      }
      const rank = (s) => (s.startsWith('CRUISING') ? 0 : s === 'IN GARAGE' ? 1 : 2);
      friends.sort((a, b) => rank(a.status) - rank(b.status) || a.username.localeCompare(b.username));
      res.json({ friends, incoming, outgoing });
    } catch (e) { console.error('[friends] list', e); res.status(500).json({ error: 'SERVER ERROR' }); }
  });

  r.post('/friends/request', requireAuth, noGuests, async (req, res) => {
    try {
      const handle = String((req.body || {}).handle || '').trim();
      const [name, tag] = handle.split('#');
      if (!/^[A-Za-z0-9_]{3,16}$/.test(name || '')) return res.status(400).json({ error: 'ENTER NAME#1234' });
      const lower = name.toLowerCase();
      let target = null;
      if (tag) target = await db.findUser(lower, tag);
      else {
        const list = await db.findUsersByName(lower);
        if (list.length > 1) return res.status(400).json({ error: 'SEVERAL ' + name.toUpperCase() + ' :: ADD THE #TAG' });
        target = list[0] || null;
      }
      if (!target) return res.status(404).json({ error: 'NO SUCH DRIVER' });
      if (target.id === req.user.id) return res.status(400).json({ error: 'THAT IS YOU' });
      const ex = await db.findFriendship(req.user.id, target.id);
      if (ex) {
        // they already asked me: accept instead of making a second request
        if (ex.status === 'pending' && ex.addressee_id === req.user.id) {
          await db.setFriendshipStatus(ex.id, 'accepted');
          hooks.notify && hooks.notify(target.id, 'friends:changed', {});
          return res.json({ ok: true, status: 'accepted' });
        }
        return res.status(409).json({ error: ex.status === 'accepted' ? 'ALREADY FRIENDS' : 'REQUEST ALREADY SENT' });
      }
      await db.createFriendship({ id: newId(), requester_id: req.user.id, addressee_id: target.id, status: 'pending', created_at: new Date().toISOString() });
      hooks.notify && hooks.notify(target.id, 'friends:request', { fromName: handleOf(req.user) });
      res.json({ ok: true, status: 'pending', handle: handleOf(target) });
    } catch (e) { console.error('[friends] request', e); res.status(500).json({ error: 'SERVER ERROR' }); }
  });

  r.post('/friends/respond', requireAuth, noGuests, async (req, res) => {
    try {
      const { requestId, action } = req.body || {};
      const f = await db.getFriendship(String(requestId || ''));
      if (!f || f.addressee_id !== req.user.id || f.status !== 'pending') return res.status(404).json({ error: 'REQUEST NOT FOUND' });
      if (action === 'accept') await db.setFriendshipStatus(f.id, 'accepted');
      else if (action === 'decline') await db.deleteFriendship(f.id);
      else return res.status(400).json({ error: 'ACCEPT OR DECLINE' });
      hooks.notify && hooks.notify(f.requester_id, 'friends:changed', {});
      res.json({ ok: true });
    } catch (e) { console.error('[friends] respond', e); res.status(500).json({ error: 'SERVER ERROR' }); }
  });

  r.delete('/friends/:friendId', requireAuth, noGuests, async (req, res) => {
    try {
      const f = await db.findFriendship(req.user.id, req.params.friendId);
      if (!f) return res.status(404).json({ error: 'NOT FRIENDS' });
      await db.deleteFriendship(f.id);
      hooks.notify && hooks.notify(req.params.friendId, 'friends:changed', {});
      res.json({ ok: true });
    } catch (e) { console.error('[friends] delete', e); res.status(500).json({ error: 'SERVER ERROR' }); }
  });

  return r;
}
