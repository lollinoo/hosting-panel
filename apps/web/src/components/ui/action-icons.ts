import {
  Archive,
  ArchiveRestore,
  ArrowLeft,
  ArrowUpRight,
  Ban,
  Check,
  CircleCheck,
  Copy,
  Database,
  Download,
  ExternalLink,
  FileUp,
  Filter,
  Folder,
  Gauge,
  Globe,
  KeyRound,
  Pencil,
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
  Trash2,
  Unlink,
  Upload,
  UserCog,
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
  /** A page of the panel. */
  open: ArrowUpRight,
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
  // Data
  copy: Copy,
  download: Download,
  upload: Upload,
  import: FileUp,
  backup: Archive,
  restore: ArchiveRestore,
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
  owner: UserCog,
  limit: Gauge,
  block: ShieldBan,
  unblock: ShieldOff,
  // Lists
  search: Search,
  filter: Filter,
  clear: X,
  test: Send,
} as const satisfies Record<string, LucideIcon>;
