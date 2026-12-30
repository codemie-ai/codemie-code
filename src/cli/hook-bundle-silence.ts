import { logger } from '../utils/logger.js';

// A hook's stdout is the agent's protocol channel and its stderr is read as the block reason, so the logger writes to
// its file only (the same switch bin/codemie.js makes for a hook).
logger.setConsoleStream(null);
