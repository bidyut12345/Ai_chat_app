import { Router } from 'express';
import * as approvals from '../services/approvals.js';
import { subscribeQuestions } from '../services/questions.js';
import { sseInit } from '../sse.js';

const router = Router();

/**
 * GET /api/events/stream
 * Unified per-user SSE stream multiplexing both tool approval prompts and
 * interactive assistant questions over one HTTP connection (avoiding HTTP/1.1
 * 6-connection pool starvation across tabs and media loads).
 */
router.get('/stream', (req, res) => {
  sseInit(res);
  const unsubApprovals = approvals.subscribe(res, req.user.id);
  const unsubQuestions = subscribeQuestions(res, req.user.id);
  const ping = setInterval(() => {
    if (!res.writableEnded) res.write(': ping\n\n');
  }, 20000);
  ping.unref?.();
  req.on('close', () => {
    clearInterval(ping);
    unsubApprovals();
    unsubQuestions();
    if (!res.writableEnded) res.end();
  });
});

export default router;
