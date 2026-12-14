// Helper programs ship as text inside main.js because a release install holds
// only main.js, manifest.json and styles.css. The plugin writes each program to
// a per-user folder and runs it with the system awk. On macOS every module runs
// under a sandbox that denies process creation, so these programs never fork:
// no system(), no command pipes, no getline from a command. They stay within
// portable POSIX awk so BWK awk (macOS), gawk and mawk give the same output.

export interface ModuleHelperSource {
  id: "gc-skew-report" | "ro-crate-packager";
  version: string;
  filename: string;
  interpreter: "/usr/bin/awk";
  description: string;
  source: string;
}

const GC_SKEW_REPORT_SOURCE = String.raw`# MolBio helper: gc-skew-report 1.0.0
# Run:     /usr/bin/awk -v window=200 -f gc-skew-report.awk input.fasta
# Version: /usr/bin/awk -v mode=version -f gc-skew-report.awk
#
# Reports GC content and GC skew, (G - C) / (G + C), in contiguous windows of
# each FASTA record, with the running (cumulative) skew. Only the letters A-Z
# count, after uppercasing; digits, spaces, gaps and stop symbols are skipped.
# Portable POSIX awk; it never starts another process. In a UTF-8 locale,
# macOS awk stops on sequence lines holding bytes that are not UTF-8; headers
# are safe in any encoding, and LC_ALL=C accepts any bytes.

function fail(message) {
  print message > "/dev/stderr"
  failed = 1
  exit 2
}

function fixed4(x,    s) {
  s = sprintf("%.4f", x)
  if (s == "-0.0000") s = "0.0000"
  return s
}

function startRecord(label) {
  name = label
  letters = 0
  gcTotal = 0
  rows = 0
  cumulative = 0
  winStart = 1
  winLen = 0
  winG = 0
  winC = 0
  split("", table)
}

function closeWindow(    skew, winEnd) {
  if (winLen == 0) return
  skew = (winG + winC > 0) ? (winG - winC) / (winG + winC) : 0
  cumulative += skew
  winEnd = winStart + winLen - 1
  rows++
  if (rows == 1 || cumulative < minSkew) { minSkew = cumulative; minAt = winEnd }
  if (rows == 1 || cumulative > maxSkew) { maxSkew = cumulative; maxAt = winEnd }
  table[rows] = winStart "\t" winEnd "\t" winG "\t" winC "\t" fixed4(skew) "\t" fixed4(cumulative)
  letters += winLen
  gcTotal += winG + winC
  winStart = winEnd + 1
  winLen = 0
  winG = 0
  winC = 0
}

# Long lines are halved first: substr() in macOS awk measures the whole
# string on every call, and the plugin writes each sequence on one line.
function addBases(bases,    total, pos, take, chunk, scratch) {
  total = length(bases)
  if (total > 4096) {
    pos = int(total / 2)
    addBases(substr(bases, 1, pos))
    addBases(substr(bases, pos + 1))
    return
  }
  pos = 1
  while (pos <= total) {
    take = width - winLen
    if (take > total - pos + 1) take = total - pos + 1
    chunk = substr(bases, pos, take)
    scratch = chunk
    winG += gsub(/G/, "", scratch)
    scratch = chunk
    winC += gsub(/C/, "", scratch)
    winLen += take
    pos += take
    if (winLen == width) closeWindow()
  }
}

function finishRecord(    i) {
  closeWindow()
  if (letters == 0) return
  if (!reported) {
    print "MolBio GC-skew report"
    print "Helper: gc-skew-report 1.0.0"
    print "Window: " width " bp"
    reported = 1
  }
  print ""
  print "Sequence: " name
  print "Length: " letters " bp"
  printf "GC content: %.2f%%\n", 100 * gcTotal / letters
  print "Cumulative skew minimum: " fixed4(minSkew) " at " minAt " bp"
  print "Cumulative skew maximum: " fixed4(maxSkew) " at " maxAt " bp"
  print ""
  print "start\tend\tg\tc\tgc_skew\tcumulative_skew"
  for (i = 1; i <= rows; i++) print table[i]
}

BEGIN {
  if (mode == "version") {
    print "gc-skew-report 1.0.0"
    versionOnly = 1
    exit 0
  }
  if (window == "") width = 200
  else if (window ~ /^[0-9]+$/ && window + 0 > 0) width = window + 0
  else fail("Window must be a positive whole number of bases.")
  # Spelled out so no locale can widen the range.
  NON_LETTER = "[^ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz]"
  startRecord("sequence")
}

{
  line = $0
  if (substr(line, length(line)) == "\r") line = substr(line, 1, length(line) - 1)
  if (substr(line, 1, 1) == ">") {
    finishRecord()
    split(substr(line, 2), words, " ")
    startRecord((words[1] == "") ? "sequence" : words[1])
    next
  }
  gsub(NON_LETTER, "", line)
  if (line != "") addBases(toupper(line))
}

END {
  if (versionOnly) exit 0
  if (failed) exit 2
  finishRecord()
  if (!reported) fail("No sequence found in the input FASTA.")
}
`;

const RO_CRATE_PACKAGER_SOURCE = String.raw`# MolBio helper: ro-crate-packager 1.0.0
# Run:     /usr/bin/awk -f ro-crate-packager.awk input.json > ro-crate-metadata.json
# Version: /usr/bin/awk -v mode=version -f ro-crate-packager.awk
# Test hook: -v epoch=<seconds since 1970-01-01 UTC> fixes today's date.
#
# Turns a MolBio share bundle, or a sequence selection sent by "Run module on
# selection", into RO-Crate 1.1 metadata. Text values are copied exactly as
# written in the input, escapes included, so nothing is decoded or re-encoded.
# Portable POSIX awk; it never starts another process.
#
# macOS awk in a UTF-8 locale stops with "multibyte conversion failure" when a
# regular expression, toupper() or tolower() meets a character cut in half or
# bytes that are not UTF-8. Slices of the input can end mid-character, so all
# text goes through index() and substr() only; regular expressions see just
# number tokens and the epoch hook, which are plain ASCII.

function fail(message) {
  print message > "/dev/stderr"
  exit 2
}

function notJson() {
  fail("Input is not valid JSON near byte " P ".")
}

# Up to n (at most 8192) characters from P. Reads through a window so that
# substr() never has to measure the whole input on every call.
function look(n) {
  if (P < bufAt || (P + n > bufAt + bufLen && bufAt + bufLen <= textLen)) {
    buf = substr(T, P, 8192)
    bufAt = P
    bufLen = length(buf)
  }
  return substr(buf, P - bufAt + 1, n)
}

function skipSpace(    c) {
  while (1) {
    c = look(1)
    if (c == "" || index(" \t\n\r", c) == 0) return
    P++
  }
}

function isAny(c, set) {
  return c != "" && index(set, c) > 0
}

function asciiLower(s,    out, i, c, k) {
  out = ""
  for (i = 1; i <= length(s); i++) {
    c = substr(s, i, 1)
    k = index(UPPER, c)
    out = out ((k > 0) ? substr(LOWER, k, 1) : c)
  }
  return out
}

function replaceAll(s, from, to,    out, k) {
  out = ""
  while ((k = index(s, from)) > 0) {
    out = out substr(s, 1, k - 1) to
    s = substr(s, k + length(from))
  }
  return out s
}

function childPath(path, key) {
  return (path == "") ? key : (path "." key)
}

# Flattens the value at P into V (raw text) and K (o, a, s, n, b or z for
# object, array, string, number, boolean, null), keyed by dotted path.
function parseValue(path, depth,    c) {
  if (depth > 100) fail("Input JSON is nested too deeply near byte " P ".")
  skipSpace()
  c = look(1)
  if (c == "{") parseObject(path, depth)
  else if (c == "[") parseArray(path, depth)
  else if (c == "\"") { V[path] = parseString(); K[path] = "s" }
  else if (c == "t" || c == "f" || c == "n") parseWord(path)
  else if (isAny(c, "-0123456789")) parseNumber(path)
  else notJson()
}

function parseObject(path, depth,    key, c) {
  K[path] = "o"
  P++
  skipSpace()
  if (look(1) == "}") { P++; return }
  while (1) {
    skipSpace()
    if (look(1) != "\"") notJson()
    key = parseString()
    skipSpace()
    if (look(1) != ":") notJson()
    P++
    parseValue(childPath(path, key), depth + 1)
    skipSpace()
    c = look(1)
    if (c == "}") { P++; return }
    if (c != ",") notJson()
    P++
  }
}

function parseArray(path, depth,    n, c) {
  K[path] = "a"
  n = 0
  P++
  skipSpace()
  if (look(1) == "]") { P++; V[path ".#"] = 0; return }
  while (1) {
    parseValue(childPath(path, n), depth + 1)
    n++
    skipSpace()
    c = look(1)
    if (c == "]") { P++; break }
    if (c != ",") notJson()
    P++
  }
  V[path ".#"] = n
}

# Returns the raw text between the quotes, escapes left as written. Short
# runs come from the read window; long ones from slices that double in size.
function parseString(    start, raw, size, chunk, q, b, c, i, k, bad) {
  P++
  start = P
  raw = ""
  size = 256
  while (1) {
    chunk = (size == 256) ? look(256) : substr(T, P, size)
    q = index(chunk, "\"")
    b = index(chunk, "\\")
    if (q == 0 && b == 0) {
      raw = raw chunk
      P += length(chunk)
      if (length(chunk) < size) notJson()
      if (size < 1048576) size *= 2
      continue
    }
    if (q > 0 && (b == 0 || q < b)) {
      raw = raw substr(chunk, 1, q - 1)
      P += q
      break
    }
    raw = raw substr(chunk, 1, b - 1)
    P += b - 1
    c = look(6)
    k = substr(c, 2, 1)
    if (k == "u") {
      for (i = 3; i <= 6; i++) {
        if (!isAny(substr(c, i, 1), "0123456789ABCDEFabcdef")) {
          P += i - 1
          notJson()
        }
      }
      raw = raw c
      P += 6
    } else if (isAny(k, "\"\\/bfnrt")) {
      raw = raw substr(c, 1, 2)
      P += 2
    } else {
      P++
      notJson()
    }
    size = 256
  }
  bad = 0
  for (i = 1; i < 32; i++) {
    k = index(raw, CONTROL[i])
    if (k > 0 && (bad == 0 || k < bad)) bad = k
  }
  if (bad > 0) {
    P = start + bad - 1
    notJson()
  }
  return raw
}

function parseWord(path,    s) {
  s = look(5)
  if (substr(s, 1, 4) == "true") { V[path] = "true"; K[path] = "b"; P += 4 }
  else if (s == "false") { V[path] = "false"; K[path] = "b"; P += 5 }
  else if (substr(s, 1, 4) == "null") { V[path] = "null"; K[path] = "z"; P += 4 }
  else notJson()
}

function parseNumber(path,    start, c, token) {
  start = P
  token = ""
  while (1) {
    c = look(1)
    if (!isAny(c, "+-.0123456789Ee")) break
    token = token c
    P++
  }
  if (token !~ /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/) {
    P = start
    notJson()
  }
  V[path] = token
  K[path] = "n"
}

# 1 when the path holds non-empty text; 0 when it is absent, null or empty.
function optionalText(path, label) {
  if (!(path in K) || K[path] == "z") return 0
  if (K[path] != "s") fail(label " must be text.")
  return V[path] != ""
}

function baseName(raw,    rest, k) {
  rest = raw
  while ((k = index(rest, "/")) > 0) rest = substr(rest, k + 1)
  return (rest == "") ? raw : rest
}

function fileId(raw) {
  return replaceAll(replaceAll(replaceAll(replaceAll(raw, "%", "%25"), " ", "%20"), "#", "%23"), "?", "%3F")
}

function hasExtension(raw, ext) {
  return length(raw) >= length(ext) && asciiLower(substr(raw, length(raw) - length(ext) + 1)) == ext
}

function formatFor(raw) {
  if (hasExtension(raw, ".md")) return "text/markdown"
  if (hasExtension(raw, ".json")) return "application/json"
  return "text/plain"
}

function doiOf(raw,    head, count, i, d) {
  head = asciiLower(substr(raw, 1, 19))
  d = raw
  count = split("https://doi.org/ http://doi.org/ https://dx.doi.org/ http://dx.doi.org/ doi:", prefixes, " ")
  for (i = 1; i <= count; i++) {
    if (substr(head, 1, length(prefixes[i])) == prefixes[i]) {
      d = substr(raw, length(prefixes[i]) + 1)
      break
    }
  }
  while (substr(d, 1, 1) == " ") d = substr(d, 2)
  return d
}

function isDate(raw,    i, month, day) {
  for (i = 1; i <= 10; i++) {
    if (i == 5 || i == 8) { if (substr(raw, i, 1) != "-") return 0 }
    else if (!isAny(substr(raw, i, 1), "0123456789")) return 0
  }
  month = substr(raw, 6, 2) + 0
  day = substr(raw, 9, 2) + 0
  return month >= 1 && month <= 12 && day >= 1 && day <= 31
}

# Howard Hinnant's civil_from_days, on whole seconds since the Unix epoch.
function civilDate(seconds,    days, z, era, doe, yoe, y, doy, mp, d, m) {
  days = int(seconds / 86400)
  if (days * 86400 > seconds) days--
  z = days + 719468
  era = int(((z >= 0) ? z : z - 146096) / 146097)
  doe = z - era * 146097
  yoe = int((doe - int(doe / 1460) + int(doe / 36524) - int(doe / 146096)) / 365)
  y = yoe + era * 400
  doy = doe - (365 * yoe + int(yoe / 4) - int(yoe / 100))
  mp = int((5 * doy + 2) / 153)
  d = doy - int((153 * mp + 2) / 5) + 1
  m = (mp < 10) ? mp + 3 : mp - 9
  if (m <= 2) y++
  return sprintf("%04d-%02d-%02d", y, m, d)
}

# srand() returns the previous seed, so a second call returns the clock
# reading taken by the first. Some awks seed with milli-, micro- or
# nanoseconds; scale those back to seconds.
function today(    now) {
  if (epoch != "") {
    if (epoch !~ /^-?[0-9]+$/) fail("The epoch test hook must be a whole number of seconds.")
    return civilDate(epoch + 0)
  }
  srand()
  now = srand()
  while (now >= 100000000000) now = int(now / 1000)
  return civilDate(now)
}

function readBundle(    count, i, n, p, key, path, id, d) {
  if (("schemaVersion" in K) && !(K["schemaVersion"] == "n" && V["schemaVersion"] + 0 == 1))
    fail("The bundle schema version must be 1.")
  if (!("title" in K) || K["title"] != "s" || split(V["title"], words, " ") == 0) fail("The bundle needs a title.")
  rootName = V["title"]
  if (optionalText("description", "The bundle's description")) rootDesc = V["description"]
  else rootDesc = "Files shared from MolBio."
  if (("created" in K) && K["created"] == "s" && isDate(V["created"])) rootDate = V["created"]
  else rootDate = today()
  license = optionalText("license", "The bundle's license") ? V["license"] : ""

  if (!("files" in K) || K["files"] != "a" || V["files.#"] + 0 < 1)
    fail("The bundle needs at least one file with a path.")
  count = V["files.#"] + 0
  for (i = 0; i < count; i++) {
    n = i + 1
    p = "files." i
    key = p ".path"
    if (K[p] != "o" || !(key in K) || K[key] != "s" || V[key] == "")
      fail("File " n " in the bundle needs a path.")
    path = V[key]
    id = fileId(path)
    nameOf[id] = optionalText(p ".name", "The name of file " n) ? V[p ".name"] : baseName(path)
    formatOf[id] = optionalText(p ".encodingFormat", "The encoding format of file " n) ? V[p ".encodingFormat"] : formatFor(path)
    descOf[id] = optionalText(p ".description", "The description of file " n) ? V[p ".description"] : ""
    if (id in seenFile) continue
    seenFile[id] = 1
    fileIds[++nFiles] = id
    fileName[nFiles] = nameOf[id]
    fileFormat[nFiles] = formatOf[id]
    fileDesc[nFiles] = descOf[id]
  }

  if (!("citations" in K) || K["citations"] == "z") return
  if (K["citations"] != "a") fail("The bundle's citations must be a list.")
  count = V["citations.#"] + 0
  for (i = 0; i < count; i++) {
    n = i + 1
    p = "citations." i
    key = p ".doi"
    d = ""
    if (K[p] == "o" && (key in K) && K[key] == "s") d = doiOf(V[key])
    if (d == "") fail("Citation " n " in the bundle needs a DOI.")
    id = "https://doi.org/" d
    titleOf[id] = optionalText(p ".title", "The title of citation " n) ? V[p ".title"] : ""
    if (id in seenCite) continue
    seenCite[id] = 1
    citeIds[++nCites] = id
    citeName[nCites] = titleOf[id]
  }
}

function sourceField(field, kind,    key) {
  key = "source." field
  if (!(key in K) || K[key] != kind || V[key] == "")
    fail("The selection needs source." field ((kind == "n") ? " as a number." : " as text."))
  return V[key]
}

function readSelection(    path, start, end, total, selected, topology, revision, base, stem) {
  if (K["sequence"] != "s") fail("The selection needs its sequence as text.")
  if (K["source"] != "o") fail("The selection needs its source note details.")
  path = sourceField("path", "s")
  revision = sourceField("revision", "s")
  start = sourceField("start", "n")
  end = sourceField("end", "n")
  total = sourceField("length", "n")
  selected = sourceField("selectedLength", "n")
  topology = sourceField("topology", "s")
  base = baseName(path)
  stem = base
  if (length(stem) > 3 && hasExtension(stem, ".md")) stem = substr(stem, 1, length(stem) - 3)
  rootName = "Sequence " start ".." end " of " stem
  rootDesc = selected " bp selected from " path " (" topology ", " total " bp), note revision " revision "."
  rootDate = today()
  license = ""
  nFiles = 1
  fileIds[1] = fileId(path)
  fileName[1] = base
  fileFormat[1] = "text/markdown"
  fileDesc[1] = ""
  selectionName = "Selected bases " start ".." end
  selectionText = V["sequence"]
  hasSelection = 1
}

function entityStart() {
  members = 0
  split("", member)
}

function addText(key, raw) {
  member[++members] = "\"" key "\": \"" raw "\""
}

function addRef(key, id) {
  member[++members] = "\"" key "\": {\n        \"@id\": \"" id "\"\n      }"
}

function addRefs(key, count, ids,    i, s) {
  s = "\"" key "\": ["
  for (i = 1; i <= count; i++)
    s = s "\n        {\n          \"@id\": \"" ids[i] "\"\n        }" ((i < count) ? "," : "")
  member[++members] = s "\n      ]"
}

function entityEnd(last,    i, s) {
  s = "    {"
  for (i = 1; i <= members; i++) s = s "\n      " member[i] ((i < members) ? "," : "")
  print s "\n    }" (last ? "" : ",")
}

function writeCrate(    i) {
  print "{"
  print "  \"@context\": \"https://w3id.org/ro/crate/1.1/context\","
  print "  \"@graph\": ["

  entityStart()
  addText("@id", "ro-crate-metadata.json")
  addText("@type", "CreativeWork")
  addRef("conformsTo", "https://w3id.org/ro/crate/1.1")
  addRef("about", "./")
  entityEnd(0)

  entityStart()
  addText("@id", "./")
  addText("@type", "Dataset")
  addText("name", rootName)
  addText("description", rootDesc)
  addText("datePublished", rootDate)
  if (license != "") addRef("license", license)
  addRefs("hasPart", nFiles, fileIds)
  if (nCites > 0) addRefs("citation", nCites, citeIds)
  entityEnd(0)

  for (i = 1; i <= nFiles; i++) {
    entityStart()
    addText("@id", fileIds[i])
    addText("@type", "File")
    addText("name", fileName[i])
    addText("encodingFormat", fileFormat[i])
    if (fileDesc[i] != "") addText("description", fileDesc[i])
    entityEnd(0)
  }

  if (hasSelection) {
    entityStart()
    addText("@id", "#selection")
    addText("@type", "CreativeWork")
    addText("name", selectionName)
    addRef("about", fileIds[1])
    addText("text", selectionText)
    entityEnd(0)
  }

  for (i = 1; i <= nCites; i++) {
    entityStart()
    addText("@id", citeIds[i])
    addText("@type", "ScholarlyArticle")
    addText("identifier", citeIds[i])
    if (citeName[i] != "") addText("name", citeName[i])
    entityEnd(0)
  }

  entityStart()
  addText("@id", "#molbio-ro-crate-packager")
  addText("@type", "SoftwareApplication")
  addText("name", "MolBio RO-Crate packager")
  addText("version", "1.0.0")
  entityEnd(0)

  entityStart()
  addText("@id", "#packaging")
  addText("@type", "CreateAction")
  addText("name", "Packaged with MolBio")
  addRef("instrument", "#molbio-ro-crate-packager")
  addRef("result", "./")
  entityEnd(1)

  print "  ]"
  print "}"
}

BEGIN {
  if (mode == "version") {
    print "ro-crate-packager 1.0.0"
    versionOnly = 1
    exit 0
  }
  # Control character 1 never appears in valid JSON, so the whole file
  # arrives as one record with its line breaks intact.
  RS = sprintf("%c", 1)
  for (i = 1; i < 32; i++) CONTROL[i] = sprintf("%c", i)
  UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ"
  LOWER = "abcdefghijklmnopqrstuvwxyz"
  SHAPE = "Input must be a MolBio share bundle or a sequence selection."
}

{ T = (NR == 1) ? $0 : (T RS $0) }

END {
  if (versionOnly) exit 0
  textLen = length(T)
  P = 1
  bufAt = 1
  bufLen = 0
  parseValue("", 0)
  skipSpace()
  if (P <= textLen) notJson()
  if (K[""] != "o") fail(SHAPE)
  if (("kind" in K) && K["kind"] == "s" && V["kind"] == "molbio-share-bundle") readBundle()
  else if (("sequence" in K) && ("source" in K)) readSelection()
  else fail(SHAPE)
  writeCrate()
}
`;

export const MODULE_HELPER_SOURCES: readonly ModuleHelperSource[] = [
  {
    id: "gc-skew-report",
    version: "1.0.0",
    filename: "gc-skew-report.awk",
    interpreter: "/usr/bin/awk",
    description: "Reports GC content and GC skew window by window for each sequence in a FASTA file, with the cumulative skew whose lowest and highest points often mark where replication starts and ends.",
    source: GC_SKEW_REPORT_SOURCE,
  },
  {
    id: "ro-crate-packager",
    version: "1.0.0",
    filename: "ro-crate-packager.awk",
    interpreter: "/usr/bin/awk",
    description: "Describes a MolBio share bundle or a selected sequence region as RO-Crate 1.1 metadata, so its files, citations and provenance travel together in a standard research-object format.",
    source: RO_CRATE_PACKAGER_SOURCE,
  },
];

export function moduleHelperSource(id: ModuleHelperSource["id"]): ModuleHelperSource {
  const helper = MODULE_HELPER_SOURCES.find((candidate) => candidate.id === id);
  if (!helper) throw new Error(`Unknown module helper: ${String(id)}`);
  return helper;
}
