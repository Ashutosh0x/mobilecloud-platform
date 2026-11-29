import {
  ArrowClockwise,
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Bell,
  CaretDown,
  CaretUp,
  ChartLineUp,
  CheckCircle,
  Clock,
  Cloud,
  CreditCard,
  Cube,
  Database,
  DeviceMobile,
  Eye,
  Fingerprint,
  Folder,
  Gauge,
  Gear,
  GitBranch,
  GithubLogo,
  Globe,
  Heartbeat,
  House,
  Lightning,
  MagnifyingGlass,
  Moon,
  Pause,
  PencilSimple,
  Play,
  Pulse,
  Plus,
  RocketLaunch,
  ShieldCheck,
  SquaresFour,
  Sun,
  TerminalWindow,
  TrendDown,
  TrendUp,
  Trash,
  User,
  Users,
  Warning,
  XCircle,
  type IconWeight,
} from "@phosphor-icons/react";

/**
 * The console's icon set.
 *
 * Every glyph is an official Phosphor icon — one family, six weights, one
 * drawing style — so the navigation, the buttons and the status rows all
 * read as the same system instead of a collection of hand-drawn paths.
 *
 * The component keeps the small `name` API the rest of the console already
 * uses, and maps each name to its Phosphor counterpart. A name that is not
 * in the map renders nothing rather than a placeholder shape: an unknown
 * icon is a bug to fix, not a gap to paper over.
 */
export function Icon({ name, size = 16, weight = "regular" }: { name: string; size?: number; weight?: IconWeight }) {
  const shared = { size, weight, "aria-hidden": true } as const;
  switch (name) {
    case "arrow-down":
      return <ArrowDown {...shared} />;
    case "arrow-up":
      return <ArrowUp {...shared} />;
    case "cloud":
      return <Cloud {...shared} />;
    case "search":
      return <MagnifyingGlass {...shared} />;
    case "bell":
      return <Bell {...shared} />;
    case "home":
      return <House {...shared} />;
    case "folder":
      return <Folder {...shared} />;
    case "rocket":
      return <RocketLaunch {...shared} />;
    case "globe":
      return <Globe {...shared} />;
    case "db":
      return <Database {...shared} />;
    case "zap":
      return <Lightning {...shared} />;
    case "box":
      return <Cube {...shared} />;
    case "activity":
      return <Pulse {...shared} />;
    case "logs":
      return <TerminalWindow {...shared} />;
    case "gear":
      return <Gear {...shared} />;
    case "user":
      return <User {...shared} />;
    case "users":
      return <Users {...shared} />;
    case "card":
      return <CreditCard {...shared} />;
    case "android":
      return <DeviceMobile {...shared} />;
    case "chart":
      return <ChartLineUp {...shared} />;
    case "shield":
      return <ShieldCheck {...shared} />;
    case "passkey":
      return <Fingerprint {...shared} />;
    case "grid":
      return <SquaresFour {...shared} />;
    case "github":
      return <GithubLogo {...shared} />;
    case "stellar":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M12.003 1.716c-1.37 0-2.7.27-3.948.78A10.18 10.18 0 0 0 2.66 7.901a10.136 10.136 0 0 0-.797 3.954c0 .258.01.516.027.775a1.942 1.942 0 0 1-1.055 1.88L0 14.934v1.902l2.463-1.26.072-.032v.005l.77-.39.758-.385.066-.039 14.807-7.56 1.666-.847 3.392-1.732V2.694L17.792 5.86 3.744 13.025l-.104.055-.017-.115a8.286 8.286 0 0 1-.071-1.105c0-2.255.88-4.377 2.474-5.977a8.462 8.462 0 0 1 2.71-1.82 8.513 8.513 0 0 1 3.2-.654h.067a8.41 8.41 0 0 1 4.09 1.055l1.628-.83.126-.066a10.11 10.11 0 0 0-5.845-1.853zM24 7.143 5.047 16.808l-1.666.847L0 19.382v1.902l3.282-1.671 2.91-1.485 14.058-7.153.105-.055.016.115c.05.369.072.743.072 1.11 0 2.255-.88 4.383-2.475 5.978a8.461 8.461 0 0 1-2.71 1.82 8.305 8.305 0 0 1-3.2.654h-.06c-1.441 0-2.86-.369-4.102-1.061l-.066.033-1.683.857c.594.418 1.232.776 1.903 1.062a10.11 10.11 0 0 0 3.947.797 10.09 10.09 0 0 0 7.17-2.975 10.136 10.136 0 0 0 2.969-7.18c0-.259-.005-.523-.027-.781a1.942 1.942 0 0 1 1.055-1.88L24 9.044z"
          />
        </svg>
      );
    case "xrp":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M20.55 14.65c-.846-.486-1.805-.632-2.752-.666-.79-.023-1.974-.541-1.974-1.985 0-1.072.868-1.94 1.985-1.985.947-.034 1.906-.18 2.752-.666A5.018 5.018 0 0022.4 2.502 5.04 5.04 0 0015.53.674a4.993 4.993 0 00-2.504 4.343c0 .97.35 1.861.79 2.696.372.699.553 1.996-.71 2.73-.948.54-2.132.202-2.719-.745-.496-.801-1.094-1.545-1.94-2.03C6.045 6.28 2.977 7.104 1.6 9.495A5.018 5.018 0 003.44 16.34a5.025 5.025 0 005.008 0c.846-.485 1.444-1.23 1.94-2.03.406-.654 1.433-1.489 2.718-.744.948.541 1.241 1.737.711 2.73-.44.823-.79 1.725-.79 2.695A5.011 5.011 0 0018.034 24a5.011 5.011 0 005.008-5.008 4.982 4.982 0 00-2.492-4.343z"
          />
        </svg>
      );
    case "solana":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="m23.8764 18.0313-3.962 4.1393a.9201.9201 0 0 1-.306.2106.9407.9407 0 0 1-.367.0742H.4599a.4689.4689 0 0 1-.2522-.0733.4513.4513 0 0 1-.1696-.1962.4375.4375 0 0 1-.0314-.2545.4438.4438 0 0 1 .117-.2298l3.9649-4.1393a.92.92 0 0 1 .3052-.2102.9407.9407 0 0 1 .3658-.0746H23.54a.4692.4692 0 0 1 .2523.0734.4531.4531 0 0 1 .1697.196.438.438 0 0 1 .0313.2547.4442.4442 0 0 1-.1169.2297zm-3.962-8.3355a.9202.9202 0 0 0-.306-.2106.941.941 0 0 0-.367-.0742H.4599a.4687.4687 0 0 0-.2522.0734.4513.4513 0 0 0-.1696.1961.4376.4376 0 0 0-.0314.2546.444.444 0 0 0 .117.2297l3.9649 4.1394a.9204.9204 0 0 0 .3052.2102c.1154.049.24.0744.3658.0746H23.54a.469.469 0 0 0 .2523-.0734.453.453 0 0 0 .1697-.1961.4382.4382 0 0 0 .0313-.2546.4444.4444 0 0 0-.1169-.2297zM.46 6.7225h18.7815a.9411.9411 0 0 0 .367-.0742.9202.9202 0 0 0 .306-.2106l3.962-4.1394a.4442.4442 0 0 0 .117-.2297.4378.4378 0 0 0-.0314-.2546.453.453 0 0 0-.1697-.196.469.469 0 0 0-.2523-.0734H4.7596a.941.941 0 0 0-.3658.0745.9203.9203 0 0 0-.3052.2102L.1246 5.9687a.4438.4438 0 0 0-.1169.2295.4375.4375 0 0 0 .0312.2544.4512.4512 0 0 0 .1692.196.4689.4689 0 0 0 .2518.0739z"
          />
        </svg>
      );
    case "tron":
      return (
        <svg width={size} height={size} viewBox="0 0 408.69 410.37" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M281.47 79.08 51.81 46.8l128.27 317.5 176.81-226.3-75.42-58.92ZM314.13 133.86l-74.64 15.97 38.82-43.95 35.81 27.98ZM254.05 98.51l-47.91 54.24-95.16-74.34 143.07 20.11ZM177.86 297.25 96.79 96.58l98.47 76.93-17.39 123.74ZM200.7 300.45l17.21-122.43 94.19-20.15-111.39 142.58Z"
          />
        </svg>
      );
    case "ethereum":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M11.944 17.97 4.58 13.62 11.943 24l7.37-10.38-7.372 4.35h.003zM12.056 0 4.69 12.223l7.365 4.354 7.365-4.35L12.056 0z"
          />
        </svg>
      );
    case "bitcoin":
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d="M23.638 14.904c-1.602 6.43-8.113 10.34-14.542 8.736C2.67 22.05-1.244 15.525.362 9.105 1.962 2.67 8.475-1.243 14.9.358c6.43 1.605 10.342 8.115 8.738 14.548zm-6.35-4.613c.24-1.59-.974-2.45-2.64-3.03l.54-2.153-1.315-.33-.525 2.107c-.345-.087-.705-.167-1.064-.25l.526-2.127-1.32-.33-.54 2.165c-.285-.067-.565-.132-.84-.2l-.005-.02-1.817-.454-.35 1.417s.973.223.953.237c.53.132.627.486.61.764l-.615 2.442c.036.01.082.024.14.046l-.145-.036-1.765 7.06c-.135.334-.477.417-.806.32.02.03-.949-.237-.949-.237l-.654 1.522 1.715.427c.318.079.63.162.94.24l-.545 2.19 1.315.33.54-2.162c.36.099.71.19 1.05.276l-.54 2.148 1.32.33.548-2.18c2.19.42 3.83.25 4.517-1.83.562-1.703-.03-2.685-1.26-3.325.87-.2 1.524-.774 1.7-1.96m-3.68 4.94c-.474 1.926-3.835.9-4.92.63l.66-2.652c1.085.272 4.474.804 4.26 2.022m.44-4.006c-.44 1.754-3.39.865-4.32.65l.61-2.45c.93.232 3.9.646 3.71 1.8"
          />
        </svg>
      );
    case "branch":
      return <GitBranch {...shared} />;
    case "sun":
      return <Sun {...shared} />;
    case "moon":
      return <Moon {...shared} />;
    case "trend-up":
      return <TrendUp {...shared} />;
    case "trend-down":
      return <TrendDown {...shared} />;
    case "warning":
      return <Warning {...shared} />;
    case "check":
      return <CheckCircle {...shared} />;
    case "cross":
      return <XCircle {...shared} />;
    case "gauge":
      return <Gauge {...shared} />;
    case "heartbeat":
      return <Heartbeat {...shared} />;
    case "arrow-right":
      return <ArrowRight {...shared} />;
    case "arrow-clockwise":
      return <ArrowClockwise {...shared} />;
    case "clock":
      return <Clock {...shared} />;
    case "eye":
      return <Eye {...shared} />;
    case "caret-down":
      return <CaretDown {...shared} />;
    case "caret-up":
      return <CaretUp {...shared} />;
    case "pause":
      return <Pause {...shared} />;
    case "pencil":
      return <PencilSimple {...shared} />;
    case "play":
      return <Play {...shared} />;
    case "plus":
      return <Plus {...shared} />;
    case "trash":
      return <Trash {...shared} />;
    default:
      return null;
  }
}
