import fs from 'fs';
import path from 'path';
import * as fmt from '../../application/presentation/cli-format.js';
import { clearTaskAgentAssignee, enforceTaskAssignee } from './task-metadata.js';
import { commitTaskFileUpdate, getTaskStorage, resolveTaskFile } from './task-file-io.js';

function parseTaskStatus(content: string) {

  // Try YAML first
  const yamlMatch = content.match(/^status:\s*([^\r\n]+)/m);
  if (yamlMatch) {
    return yamlMatch[1].trim().toLowerCase();
  }

  // Try rendered format
  const statusMatch = content.match(/^Status:\s*(.*)$/m);
  if (statusMatch) {
    return statusMatch[1].replace(/^[○●\(\)\s]+/, '').trim().toLowerCase();
  }

  return null;
}

function getTaskStatus(taskFilePath: string) {
  if (!taskFilePath || !fs.existsSync(taskFilePath)) {return null;}
  return parseTaskStatus(fs.readFileSync(taskFilePath, 'utf8'));
}

/** @param {string} taskFilePath @param {string} newStatus @returns {boolean} */
function setTaskStatus(taskFilePath: string, newStatus: string) {
  if (!taskFilePath || !fs.existsSync(taskFilePath)) {return false;}
  let content = fs.readFileSync(taskFilePath, 'utf8');

  // Update YAML
  const yamlMatch = content.match(/^status:\s*([^\r\n]+)/m);
  if (yamlMatch) {
    content = content.replace(/^status:\s*.*$/m, `status: ${newStatus}`);
  }

  // Update rendered status line (e.g., "Status: ○ backlog")
  // Map internal status to display markers if needed, but for now just text update
  const statusMatch = content.match(/^Status:\s*(.*)$/m);
  if (statusMatch) {
    const original = statusMatch[1];
    // Keep markers like ○ if they exist
    const markerMatch = original.match(/^([○●\(\)\s]+)/);
    const marker = markerMatch ? markerMatch[1] : '';
    content = content.replace(/^Status:\s*.*$/m, `Status: ${marker}${newStatus}`);
  }

  fs.writeFileSync(taskFilePath, content, 'utf8');
  return true;
}

/**
 * @param {string} slug
 * @param {string} [rootDir]
 * @returns {boolean}
 */
function completeTask(slug: string, rootDir: string = process.cwd()): boolean {
  const resolution = resolveTaskFile(slug, rootDir);
  const { tasksDir, completedDir } = getTaskStorage(rootDir);
  const hasCompletedTwin = resolution.reason === 'ambiguous'
    && resolution.matches.length === 2
    && resolution.matches.some(file => file.startsWith(completedDir + path.sep));
  const taskFilePath = resolution.ok
    ? resolution.taskFile
    : hasCompletedTwin
      ? resolution.matches.find(file => file.startsWith(tasksDir + path.sep))
      : undefined;

  if (!taskFilePath) {return false;}
  const fileName = path.basename(taskFilePath);

  if (!taskFilePath.includes(tasksDir)) {
    // Already in completed or somewhere else
    setTaskStatus(taskFilePath, 'done');
    return true;
  }

  if (!fs.existsSync(completedDir)) {
    fs.mkdirSync(completedDir, { recursive: true });
  }

  const targetPath = path.join(completedDir, fileName);

  // Set status before moving
  setTaskStatus(taskFilePath, 'done');

  if (hasCompletedTwin) {
    fs.rmSync(taskFilePath);
    return true;
  }

  fs.renameSync(taskFilePath, targetPath);
  return true;
}


/**
 * Move a task file into the archive store — the one board authority that hides
 * a mission from every lane. Cancellation deletes lifecycle rows, which the
 * board does not read; without this the cancelled card is re-projected from
 * its task file on the very next refresh.
 *
 * @param {string} slug
 * @param {string} [rootDir]
 * @returns {boolean} whether a task file for the slug is now archived
 */
function archiveTask(slug: string, rootDir: string = process.cwd()): boolean {
  const resolution = resolveTaskFile(slug, rootDir);
  const taskFilePath = resolution.ok ? resolution.taskFile : undefined;
  if (!taskFilePath) { return false; }
  const { archiveTasksDir } = getTaskStorage(rootDir);
  if (taskFilePath.startsWith(archiveTasksDir + path.sep)) { return true; }
  fs.mkdirSync(archiveTasksDir, { recursive: true });
  fs.renameSync(taskFilePath, path.join(archiveTasksDir, path.basename(taskFilePath)));
  return true;
}

/**
 * Transition a task to a new status, optionally enforcing an implementer,
 * restoring a prior assignee, or clearing agent assignees,
 * and commit the change to the mission branch.
 */
function applyTaskStateChange(taskFile: string, newStatus: string, implementer: string | null, clearAssignee: boolean): { changed: boolean; currentStatus: string | null } {
  let changed = false;
  if (implementer) {
    changed = enforceTaskAssignee(taskFile, implementer);
  } else if (clearAssignee) {
    changed = clearTaskAgentAssignee(taskFile);
  }
  const currentStatus = getTaskStatus(taskFile);
  if (currentStatus !== newStatus && setTaskStatus(taskFile, newStatus)) {
    changed = true;
  }
  return { changed, currentStatus };
}

/**
 * @param {string} slug
 * @param {string} newStatus
 * @param {{implementer?: string|null, clearAssignee?: boolean, rootDir?: string, log?: (_message: string) => void}} [opts]
 * @returns {Promise<boolean>}
 */
async function transitionTask(slug: string, newStatus: string, { implementer = null, clearAssignee = false, rootDir = process.cwd(), log = fmt.log.plain }: { implementer?: string | null | undefined, clearAssignee?: boolean, rootDir?: string, log?: (_message: string) => void } = {}) {
  const resolution = resolveTaskFile(slug, rootDir);
  if (!resolution.ok) {
    log(fmt.status('WARN', `Could not transition task ${fmt.slug(slug)}: ${resolution.reason}`));
    return false;
  }

  const taskFile = resolution.taskFile as string;

  // Guard: reject suffixed slugs (e.g. "architecture migration-regress") to prevent
  // resolveTaskFile's base-ID fallback from silently committing to the
  // wrong task file when the slug's base ID does not match the resolved
  // file's frontmatter id.  See architecture migration for the original incident.
  const slugHasSuffix = /^(task-\d+)-/i.test(slug);
  if (slugHasSuffix) {
    log(fmt.status('WARN',
      `Task ${fmt.slug(slug)} rejected: slug "${slug}" has a suffix; ` +
      'use the exact task id instead to avoid committing to the wrong file.'));
    return false;
  }

  const { changed } = applyTaskStateChange(taskFile, newStatus, implementer, clearAssignee);

  if (changed) {
    let msg = `backlog(${slug}): transition to ${newStatus}`;
    if (implementer) {msg += ` and implementer=${implementer}`;}
    
    if (commitTaskFileUpdate(taskFile, msg, rootDir)) {
      log(fmt.status('PASS', `Task ${fmt.slug(slug)} transitioned to ${newStatus}${implementer ? ' (assignee=' + fmt.agent(implementer) + ')' : ''} and committed.`));
      return true;
    }
    return false;
  }

  return true; // Already in the desired state
}

export {
  archiveTask,
  completeTask,
  getTaskStatus,
  setTaskStatus,
  transitionTask,
};
