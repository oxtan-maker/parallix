import path from 'node:path';
import fs from 'node:fs';
import { DEEPINFRA_API_KEY, DEEPINFRA_CREDENTIAL_FD } from '../config/deepinfra-environment.js';

export type TmuxStreamInput = 'output' | 'coordinator';

export function outputHandoff(scratch: string) {
  return {
    ready: () => fs.existsSync(path.join(scratch, 'output.ready')),
    complete: (status: number) => fs.writeFileSync(path.join(scratch, 'output.status'), String(status)),
    drained: () => fs.existsSync(path.join(scratch, 'output.drained')),
  };
}

/** Single-quote one value for POSIX `sh`. */
export function shellQuote(value: string): string {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function consolePxScript(command: string | undefined, mission: string): string {
  if (!command) { return '#!/bin/sh\nexit 127\n'; }
  // A px child starts an interactive Bash that reads the operator's rc files
  // before exec. Those files may run px themselves (`eval "$(px shell-init)"`),
  // which would re-enter this wrapper without end: the marker makes the nested
  // call exec the CLI directly, and is dropped before the real command runs.
  const quoted = shellQuote(command);
  return ['#!/bin/sh',
    `export PARALLIX_MISSION_TERMINAL=${shellQuote(mission)}`,
    `if [ -n "$PARALLIX_CONSOLE_PX" ]; then exec ${quoted} "$@"; fi`,
    `PARALLIX_CONSOLE_PX=1 exec /bin/bash -ic 'unset PARALLIX_CONSOLE_PX; exec "$@"' bash ${quoted} "$@"`, ''].join('\n');
}

/** Record the pane command identity for supervision before starting it or relaying output. */
export function commandScript(socketPath: string, scratch: string, cwd: string, command: string, args: readonly string[], hasInput: boolean, streamInput?: TmuxStreamInput): string {
  const input = shellQuote(path.join(scratch, 'stdin'));
  const transport = shellQuote(path.join(scratch, 'transport'));
  return [
    '#!/bin/sh',
    // tmux can fall back to another directory if its requested start directory has disappeared.
    `if ! CDPATH= cd -P -- ${shellQuote(cwd)} 2>/dev/null; then printf '%s\\n' ${shellQuote(`Workflow checkout is unavailable: ${cwd}`)} >&2; exit 1; fi`,
    `{ printf '%s\\n' "$$"; if [ -r /proc/$$/stat ]; then cat /proc/$$/stat; else ps -p "$$" -o lstart=; fi; } > ${shellQuote(path.join(scratch, 'command.identity.tmp'))}`,
    `mv ${shellQuote(path.join(scratch, 'command.identity.tmp'))} ${shellQuote(path.join(scratch, 'command.identity'))}`,
    `printf '%s' "$$" > ${shellQuote(path.join(scratch, 'command.pid'))}`,
    `tmux -S ${shellQuote(socketPath)} set-option -w -t "$TMUX_PANE" ${streamInput === 'output' ? '@px_relay_pid' : '@px_command_pid'} "$$"`,
    ...(hasInput ? [`exec 3< ${input} || exit 66`, `rm -f ${input}`] : []),
    ...(streamInput ? [`exec 4< ${transport} || exit 70`, `rm -f ${transport}`] : []),
    ...(streamInput === 'output' ? [
      `: > ${shellQuote(path.join(scratch, 'output.ready'))} || exit 70`,
      'cat <&4 4<&- || exit 70',
      `: > ${shellQuote(path.join(scratch, 'output.drained'))} || exit 70`,
      `exit "$(cat ${shellQuote(path.join(scratch, 'output.status'))} 2>/dev/null || printf 70)"`,
    ] : [
      ...(streamInput === 'coordinator' ? [`export ${DEEPINFRA_CREDENTIAL_FD}=4`] : []),
      `exec ${[command, ...args].map(shellQuote).join(' ')}${hasInput ? ' <&3 3<&-' : ''}`,
    ]),
    '',
  ].join('\n');
}

/**
 * A plain pane replaces its shell with the command so tmux retains its status
 * or signal. A relay or presenter drains output before returning provider status.
 */
export function paneScript(socketPath: string, windowName: string, scratch: string, presenter?: { readonly command: string; readonly args: readonly string[] }): string {
  const t = `tmux -S ${shellQuote(socketPath)}`;
  const setup = [
    '#!/bin/sh',
    `${t} wait-for ${shellQuote(`${windowName}-go`)}`,
    `unset ${DEEPINFRA_API_KEY} ${DEEPINFRA_CREDENTIAL_FD}`,
    `. ${shellQuote(path.join(scratch, 'pane.env'))}`,
    `rm -f ${shellQuote(path.join(scratch, 'pane.env'))}`,
  ];
  if (!presenter) {
    return [...setup, `exec sh ${shellQuote(path.join(scratch, 'command.sh'))}`, ''].join('\n');
  }
  const agentOut = shellQuote(path.join(scratch, 'agent.out'));
  return [...setup,
    `mkfifo ${agentOut}`,
    `tee ${shellQuote(path.join(scratch, 'raw'))} < ${agentOut} | ${[presenter.command, ...presenter.args].map(shellQuote).join(' ')} &`,
    'presenter=$!',
    `sh ${shellQuote(path.join(scratch, 'command.sh'))} > ${agentOut} 2>&1`,
    'status=$?',
    'wait "$presenter"',
    `printf '%s' "$status" > ${shellQuote(path.join(scratch, 'status'))}`,
    `${t} set-option -w -t "$TMUX_PANE" @px_host_pid ''`,
    `${t} set-option -w -t "$TMUX_PANE" @px_supervisor_pid ''`,
    `${t} set-option -w -t "$TMUX_PANE" @px_command_pid ''`,
    `${t} set-option -w -t "$TMUX_PANE" @px_relay_pid ''`,
    `${t} wait-for ${shellQuote(`${windowName}-done`)}`,
    'exit "$status"',
    '',
  ].join('\n');
}
