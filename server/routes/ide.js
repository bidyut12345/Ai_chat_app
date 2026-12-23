/**
 * Express routes for the standalone Antigravity IDE Control feature.
 * Mounted behind `requireAuth` + `requireAdmin` in `server/index.js`.
 */
import { Router } from 'express';
import {
  IdeError,
  getIdeFeatureStatus,
  listIdeInstances,
  openIdeWorkspace,
  getIdeState,
  listIdeConversations,
  selectIdeConversation,
  createIdeConversation,
  sendIdeMessage,
  cancelIdeTurn,
  focusIdeWindow,
  closeIdeWindow,
  getIdeChangedFiles,
  getIdeFileDiff
} from '../services/antigravityIde.js';

const router = Router();

function handleError(res, err) {
  if (err instanceof IdeError) {
    return res.status(err.status || 400).json({
      error: err.message,
      code: err.code || 'ide_error',
      ...(err.details ? { details: err.details } : {})
    });
  }
  console.error('[ide]', err);
  return res.status(500).json({ error: err?.message || 'Internal IDE control error' });
}

router.get('/status', (req, res) => {
  try {
    res.json(getIdeFeatureStatus());
  } catch (e) {
    handleError(res, e);
  }
});

router.get('/instances', async (req, res) => {
  try {
    const refresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const data = await listIdeInstances({ refresh });
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/open', async (req, res) => {
  try {
    const targetPath = req.body?.path;
    const newWindow = req.body?.newWindow !== false;
    const data = await openIdeWorkspace({ targetPath, newWindow });
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.get('/instances/:hwnd/state', async (req, res) => {
  try {
    const data = await getIdeState(req.params.hwnd);
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.get('/instances/:hwnd/conversations', async (req, res) => {
  try {
    const expand = req.query.expand === '1' || req.query.expand === 'true';
    const data = await listIdeConversations(req.params.hwnd, { expand });
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/instances/:hwnd/conversations/new', async (req, res) => {
  try {
    const initialMessage = req.body?.initialMessage || '';
    const data = await createIdeConversation(req.params.hwnd, { initialMessage });
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/instances/:hwnd/conversations/select', async (req, res) => {
  try {
    const title = req.body?.title || '';
    const index = req.body?.index;
    const data = await selectIdeConversation(req.params.hwnd, { title, index });
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/instances/:hwnd/send', async (req, res) => {
  try {
    const message = req.body?.message;
    const conversationTitle = req.body?.conversationTitle || '';
    const submit = req.body?.submit !== false;
    const data = await sendIdeMessage(req.params.hwnd, { message, conversationTitle, submit });
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/instances/:hwnd/cancel', async (req, res) => {
  try {
    const data = await cancelIdeTurn(req.params.hwnd);
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/instances/:hwnd/focus', async (req, res) => {
  try {
    const data = await focusIdeWindow(req.params.hwnd);
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.post('/instances/:hwnd/close', async (req, res) => {
  try {
    const data = await closeIdeWindow(req.params.hwnd);
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.get('/instances/:hwnd/changes', async (req, res) => {
  try {
    const expand = req.query.expand === '1' || req.query.expand === 'true';
    const data = await getIdeChangedFiles(req.params.hwnd, { expand });
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

router.get('/file-diff', (req, res) => {
  try {
    const data = getIdeFileDiff(req.query.path);
    res.json(data);
  } catch (e) {
    handleError(res, e);
  }
});

export default router;
