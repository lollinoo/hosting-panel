import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowRight,
  Ban,
  Check,
  CircleArrowUp,
  CircleCheck,
  Copy,
  Database,
  Download,
  ExternalLink,
  FileText,
  FileUp,
  Filter,
  Folder,
  FolderArchive,
  FolderInput,
  Gauge,
  Globe,
  KeyRound,
  LogOut,
  Package,
  PackageOpen,
  Pencil,
  PlugZap,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  RotateCw,
  ScrollText,
  Search,
  Send,
  Settings,
  ShieldBan,
  ShieldCheck,
  ShieldOff,
  Smartphone,
  Square,
  SquareTerminal,
  TextCursorInput,
  Trash2,
  Undo2,
  Unlink,
  Upload,
  UserPen,
  X,
  type LucideIcon,
} from "lucide-react";

/**
 * One icon per verb, so every page draws the same action the same way (DESIGN.md, "Icons"). A button that starts a named
 * action in a page header, a panel header, a toolbar or a menu takes its icon from here. A form's own submit and cancel
 * have none, so there is no `save`. Where the sidebar has an icon for a thing, the action about that thing reuses it.
 */
export const ACTION_ICON = {
  // Objects and pages
  add: Plus,
  edit: Pencil,
  /** Removing a thing for good. */
  delete: Trash2,
  /** Taking a thing off another without deleting it, such as a domain from a site. */
  unlink: Unlink,
  /** A page of the panel: an arrow that does not leave it, ArrowUpRight reads as an external link. */
  open: ArrowRight,
  /** A page in a new tab. */
  external: ExternalLink,
  back: ArrowLeft,
  settings: Settings,
  // Running things
  start: Play,
  stop: Square,
  restart: RotateCw,
  retry: RotateCcw,
  refresh: RefreshCw,
  apply: Check,
  /** A newer version to put in place: the panel's, a package set's, a site's image. `download` is a file. */
  update: CircleArrowUp,
  // Data
  copy: Copy,
  download: Download,
  upload: Upload,
  import: FileUp,
  backup: Archive,
  restore: ArchiveRestore,
  /** Going back to an earlier release of an application: a version, not a backup. */
  rollback: Undo2,
  /** Retiring a thing that other things still point at, such as a backup destination: it stays, and nothing new goes to it. */
  archive: FolderArchive,
  // Files
  move: FolderInput,
  /** Change a name; `edit` changes what is inside a file. */
  rename: TextCursorInput,
  /** Zip the selection; `extract` unzips an archive. */
  compress: Package,
  extract: PackageOpen,
  // Places
  logs: ScrollText,
  terminal: SquareTerminal,
  files: Folder,
  database: Database,
  domain: Globe,
  certificate: ShieldCheck,
  // People and access
  password: KeyRound,
  twoFactor: Smartphone,
  disable: Ban,
  enable: CircleCheck,
  /** UserPen: UserCog is the Account page's icon in the sidebar. */
  owner: UserPen,
  limit: Gauge,
  block: ShieldBan,
  unblock: ShieldOff,
  /** Signing out, or ending a support visit: leaving a place the person entered. */
  leave: LogOut,
  /** Reading the whole record of a row: an event's details. */
  details: FileText,
  // Lists
  search: Search,
  filter: Filter,
  clear: X,
  /** Send a test message. A page that checks a connection adds its own verb (`check`, `PlugZap`). */
  test: Send,
  /** Check that a connection works (a backup destination, a mail relay's server): `Send` is for sending a test message. */
  check: PlugZap,
} as const satisfies Record<string, LucideIcon>;
