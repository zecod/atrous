// Projects inside a folder: what "Browse folder" offers to add under the folder picked.
// A folder holding several apps (pocketnote/ with backend/, web/, ios/, android/) becomes a space
// with a space per app nested under it in the sidebar (my-spaces/nest.js); the parent's agents
// still start in the parent folder, so they can reach every app at once.
//
// One level down only, one process (sh, or PowerShell on Windows), on the space's machine.

// Files that make a folder a project. Folder-like ones (*.xcodeproj, …) are matched by suffix.
export const MARKERS = [
  ".git", "package.json", "deno.json", "Cargo.toml", "go.mod", "pyproject.toml", "requirements.txt", "setup.py",
  "Gemfile", "composer.json", "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts",
  "pubspec.yaml", "Package.swift", "mix.exs", "CMakeLists.txt",
];
export const SUFFIXES = [".xcodeproj", ".xcworkspace", ".sln", ".csproj"];
// Folders that hold build output or dependencies, never a project of their own.
export const SKIP = ["node_modules", "vendor", "target", "build", "dist", "out", "Pods", "DerivedData", "venv", "__pycache__"];

const quotePs = (s) => `'${s.replace(/'/g, "''")}'`;

// The command that lists `folder`'s projects: "top yes|no" (the folder itself is a git checkout),
// then "sub\t<name>\t<marker> <marker>…" per subfolder with a marker.
export function scanCommand(folder, win) {
  if (win) {
    const list = (xs) => `@(${xs.map(quotePs).join(",")})`;
    const script = [
      `$p = ${quotePs(folder)}`,
      "if (-not (Test-Path -LiteralPath $p -PathType Container)) { exit 1 }",
      `$markers = ${list(MARKERS)}; $skip = ${list(SKIP)}`,
      "if (Test-Path -LiteralPath (Join-Path $p '.git')) { 'top yes' } else { 'top no' }",
      "Get-ChildItem -LiteralPath $p -Directory -Force | Where-Object { -not $_.Name.StartsWith('.') -and $skip -notcontains $_.Name } | ForEach-Object {",
      "  $m = @(Get-ChildItem -LiteralPath $_.FullName -Force -Name | Where-Object { $markers -ccontains $_ -or $_ -match '\\.(xcodeproj|xcworkspace|sln|csproj)$' })",
      "  if ($m.Count) { \"sub`t$($_.Name)`t$($m -join ' ')\" }",
      "}",
    ].join("\n");
    return { cmd: "powershell.exe", args: ["-NoProfile", "-NonInteractive", "-Command", script] };
  }
  const script = [
    'cd "$1" || exit 1',
    'if [ -e .git ]; then echo "top yes"; else echo "top no"; fi',
    "for d in */; do",
    '  d=${d%/}; [ -d "$d" ] || continue',
    `  case "$d" in ${SKIP.join("|")}) continue;; esac`,
    '  m=""',
    `  for f in ${MARKERS.join(" ")}; do [ -e "$d/$f" ] && m="$m $f"; done`,
    `  for f in ${SUFFIXES.map((s) => `"$d"/*${s}`).join(" ")}; do [ -e "$f" ] && m="$m \${f##*/}"; done`,
    '  [ -n "$m" ] && printf "sub\\t%s\\t%s\\n" "$d" "${m# }"',
    "done",
    "exit 0",
  ].join("\n");
  return { cmd: "sh", args: ["-c", script, "sh", folder] };
}

// The command's output -> { top: the folder is a git checkout, subs: [{ name, markers }] } by name.
export function parseScan(stdout) {
  let top = false;
  const subs = [];
  for (const line of (stdout ?? "").split(/\r?\n/)) {
    if (line.startsWith("top ")) top = line.slice(4).trim() === "yes";
    else if (line.startsWith("sub\t")) {
      const [, name, markers = ""] = line.split("\t");
      if (name) subs.push({ name, markers: markers.trim().split(/\s+/).filter(Boolean) });
    }
  }
  subs.sort((a, b) => a.name.localeCompare(b.name));
  return { top, subs };
}

// The subfolders worth offering. Inside a git checkout (a monorepo's packages, a crate in a
// workspace) only checkouts of their own are separate projects; elsewhere any marker counts.
export function offered({ top, subs }) {
  return top ? subs.filter((s) => s.markers.includes(".git")) : subs;
}

const KINDS = [
  [/\.(xcodeproj|xcworkspace)$/, "Xcode"], [/^Package\.swift$/, "Swift"], [/^pubspec\.yaml$/, "Flutter"],
  [/^(build|settings)\.gradle(\.kts)?$/, "Gradle"], [/^pom\.xml$/, "Maven"], [/^package\.json$/, "Node"],
  [/^deno\.json$/, "Deno"], [/^Cargo\.toml$/, "Rust"], [/^go\.mod$/, "Go"],
  [/^(pyproject\.toml|requirements\.txt|setup\.py)$/, "Python"], [/^Gemfile$/, "Ruby"], [/^composer\.json$/, "PHP"],
  [/^mix\.exs$/, "Elixir"], [/\.(sln|csproj)$/, ".NET"], [/^CMakeLists\.txt$/, "CMake"],
];

// What a project is, for its row: "Node · git", "Xcode · git", "Gradle".
export function kindOf(markers) {
  const kinds = [];
  for (const [re, label] of KINDS) if (markers.some((m) => re.test(m)) && !kinds.includes(label)) kinds.push(label);
  return [...kinds.slice(0, 2), ...(markers.includes(".git") ? ["git"] : [])].join(" · ");
}
