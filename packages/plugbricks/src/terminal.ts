// What a person sees in a terminal, and only there: the banner of the long commands and colours on the level of a line. The words
// stay the same, so a script that reads `error CODE` reads the same text; a pipe, a file, a CI or --json get no escape code and
// no banner. NO_COLOR (https://no-color.org) turns both off, PLUGBRICKS_NO_BANNER the banner alone.

/** What the streams are: given by bin.ts from the process, absent in tests and for the admin's child processes. */
export interface Terminal {
  /** Standard output is a terminal that takes colours. */
  stdout: boolean;
  /** Standard error is a terminal that takes colours. */
  stderr: boolean;
  /** The banner may be shown (standard output is a terminal, and neither NO_COLOR nor PLUGBRICKS_NO_BANNER is set). */
  banner: boolean;
}

/** From the process: a stream is a terminal, and the environment does not refuse colours or the banner. */
export function terminalOf(isTty: { stdout: boolean; stderr: boolean }, env: NodeJS.ProcessEnv = process.env): Terminal | undefined {
  // NO_COLOR: present and not empty, whatever its value.
  const noColor = env.NO_COLOR !== undefined && env.NO_COLOR !== "";
  if (noColor || env.TERM === "dumb") return undefined;
  const stdout = isTty.stdout;
  const stderr = isTty.stderr;
  if (!stdout && !stderr) return undefined;
  const noBanner = env.PLUGBRICKS_NO_BANNER !== undefined && env.PLUGBRICKS_NO_BANNER !== "" && env.PLUGBRICKS_NO_BANNER !== "0";
  return { stdout, stderr, banner: stdout && !noBanner };
}

const paint = (code: string) => (text: string) => `\x1b[${code}m${text}\x1b[0m`;
export const red = paint("1;31");
export const yellow = paint("1;33");
export const cyan = paint("36");
export const dim = paint("2");

/** The name in big letters (figlet's standard font), the version under its right end. */
const LETTERS = [
  "       _             _          _      _",
  " _ __ | |_   _  __ _| |__  _ __(_) ___| | _____",
  "| '_ \\| | | | |/ _` | '_ \\| '__| |/ __| |/ / __|",
  "| |_) | | |_| | (_| | |_) | |  | | (__|   <\\__ \\",
  "| .__/|_|\\__,_|\\__, |_.__/|_|  |_|\\___|_|\\_\\___/",
  "|_|            |___/",
];

/** The banner's lines, coloured or not. */
export function banner(version: string, color: boolean): string[] {
  const width = Math.max(...LETTERS.map((l) => l.length));
  const last = LETTERS.length - 1;
  return [
    ...LETTERS.map((line, i) => {
      const text = color ? cyan(line) : line;
      return i === last ? `${text}${" ".repeat(width - line.length - version.length)}${color ? dim(version) : version}` : text;
    }),
    "",
  ];
}

/** The commands that run until they are stopped, or that show the help: the banner is theirs. */
export function showsBanner(command: string | undefined, options: { help?: boolean; follow?: boolean; json?: boolean }): boolean {
  if (options.json) return false;
  if (command === undefined || options.help) return true;
  return command === "admin" || command === "dev" || (command === "logs" && options.follow === true);
}

/** A line of standard error, its level coloured: `error`, `warning`. */
export function levelColored(line: string): string {
  const m = /^(error|warning)(\b.*)$/s.exec(line);
  if (!m) return line;
  return (m[1] === "error" ? red(m[1]) : yellow(m[1])) + m[2];
}

/** A line of progress: the command run (`$ …`) in cyan, a warning's level in yellow. */
export function progressColored(line: string): string {
  if (line.startsWith("$ ")) return cyan(line);
  return levelColored(line);
}
