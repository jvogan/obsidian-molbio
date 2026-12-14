/**
 * glossary-modal.ts — Plain-English glossary for jargon-heavy plugin surfaces.
 *
 * The plugin uses a lot of molecular-biology and tooling vocabulary (ORF,
 * .ab1, Golden Gate, RO-Crate, Sanger, MSA, …) that new and crossover users
 * (bio → engineer, engineer → bio) stumble on. This modal is one place to
 * skim or search it.
 *
 * `GlossaryModal` is the home for that vocabulary:
 *   - Title + subtitle line up with the welcome modal's vocab chip
 *   - A search input live-filters by term OR definition match
 *   - Each entry renders as a `<details>` accordion so the modal stays compact
 *   - Optional "see also" links navigate within the same modal (no jumps
 *     between modals — we just open the targeted entry's accordion)
 *
 * The entry list is a const array at the top of the file so adding/editing
 * a definition is a single diff.
 *
 * Wired into the welcome modal's secondary chip row + a `MolBio: Open
 * glossary` command in main.ts.
 */

import { App, setIcon } from "obsidian";
import { MolBioModal } from "./molbio-modal";

// ── Data ───────────────────────────────────────────────────────────────────

interface GlossaryEntry {
  /** Display term, used both as `<summary>` label and `seeAlso` target key. */
  term: string;
  /** Plain-English definition, no jargon beyond what we define elsewhere. */
  definition: string;
  /** Optional cross-references to other terms in this glossary. Matched by
   *  exact term string. Unknown terms are silently dropped at render time. */
  seeAlso?: string[];
}

/**
 * Seed glossary entries. Sorted alphabetically for stable rendering — the
 * search input is the primary discovery mechanism, but alphabetical order
 * doubles as a fallback skim path.
 *
 * Maintenance: keep terms unique (the test script enforces this) and keep
 * definitions ≤ 2 sentences so the accordion bodies stay scannable. Use
 * `seeAlso` for related-concept handoffs rather than inlining cross-refs in
 * the definition prose.
 */
export const GLOSSARY_ENTRIES: GlossaryEntry[] = [
  {
    term: ".ab1",
    definition:
      "Binary file format for Sanger sequencing traces. Contains the raw chromatogram and base calls.",
    seeAlso: ["Sanger"],
  },
  {
    term: "Annotation",
    definition:
      "Adding metadata (feature labels, descriptions) to a raw sequence.",
    seeAlso: ["Feature", "GenBank"],
  },
  {
    term: "Antibiotic resistance",
    definition:
      "A gene in a plasmid that lets cells carrying it survive a specific antibiotic. Used to select successfully-transformed cells. Common markers: AmpR (ampicillin), KanR (kanamycin), CmR (chloramphenicol).",
    seeAlso: ["Vector"],
  },
  {
    term: "BLAST",
    definition:
      "Basic Local Alignment Search Tool — NCBI's web service for finding similar sequences in their database.",
  },
  {
    term: "Codon optimization",
    definition:
      "Replacing rare codons in a gene with synonymous frequent codons to improve expression in a target organism.",
    seeAlso: ["ORF"],
  },
  {
    term: "CRISPR",
    definition:
      "Clustered Regularly Interspaced Short Palindromic Repeats — bacterial immunity system co-opted for programmable DNA cutting (Cas9 + guide RNA).",
    seeAlso: ["sgRNA"],
  },
  {
    term: "ELN",
    definition:
      "Electronic Notebook — a structured digital alternative to paper records.",
    seeAlso: ["Provenance"],
  },
  {
    term: "FASTA",
    definition:
      "A simple text format for DNA/protein sequences: `>name` header + sequence lines.",
    seeAlso: ["GenBank"],
  },
  {
    term: "Feature",
    definition:
      "An annotated region on a plasmid, such as a gene, promoter, terminator, or origin of replication. Stored in GenBank format with type, name, and location.",
    seeAlso: ["Plasmid", "GenBank", "Annotation"],
  },
  {
    term: "GenBank",
    definition:
      "NCBI's standard text format for annotated DNA sequences (.gb / .gbk).",
    seeAlso: ["FASTA", "Annotation"],
  },
  {
    term: "Gibson assembly",
    definition:
      "A method to join multiple DNA fragments with overlapping ends in a single isothermal reaction.",
    seeAlso: ["Golden Gate", "Ligation"],
  },
  {
    term: "Golden Gate",
    definition:
      "A cloning method using Type IIS enzymes (BsaI, BsmBI) that cut outside their recognition site, enabling scarless assembly.",
    seeAlso: ["Gibson assembly", "Restriction enzyme"],
  },
  {
    term: "HTTP bridge",
    definition:
      "An optional authenticated local HTTP server (default 127.0.0.1:7474) the plugin exposes for agents to read/write plasmids and run operations. Its bearer token rotates on restart and stays in a protected runtime file; turn it on in Settings → Advanced → HTTP bridge.",
    seeAlso: ["Registered operation", "MCP server"],
  },
  {
    term: "Index health",
    definition:
      "This plugin's diagnostic surface for vault scan performance, parse errors, and metadata consistency.",
  },
  {
    term: "lacZ / blue-white screening",
    definition:
      "A reporter gene that produces a blue color when functional. When a new sequence disrupts lacZ, colonies turn white — a quick visual screen for successful insertion.",
    seeAlso: ["MCS"],
  },
  {
    term: "Ligation",
    definition:
      "The enzymatic joining of two DNA ends, typically using T4 DNA ligase, after restriction digest.",
    seeAlso: ["Restriction enzyme", "Gibson assembly"],
  },
  {
    term: "MCP server",
    definition:
      "Model Context Protocol — a standardized way for AI clients (Claude Desktop, Claude Code) to call plugin operations. The MCP server lives in mcp-server/molbio-mcp.js and mirrors the HTTP bridge endpoints.",
    seeAlso: ["HTTP bridge", "Registered operation"],
  },
  {
    term: "MCS",
    definition:
      "Multiple Cloning Site — a short stretch of plasmid containing many unique restriction enzyme sites. Lets you cut at exactly the right spot to insert a fragment.",
    seeAlso: ["Restriction enzyme", "Ligation"],
  },
  {
    term: "Module adapter",
    definition:
      "A pluggable backend for analysis, such as an alignment engine or structure predictor. Manage adapters in Module Manager under Settings → Advanced or 'Settings: Module manager'.",
    seeAlso: ["MSA"],
  },
  {
    term: "MolBio module",
    definition:
      "A pluggable analysis backend, such as an alignment engine or structure predictor — open Module Manager to configure it.",
  },
  {
    term: "MSA",
    definition:
      "Multiple Sequence Alignment — aligning ≥3 sequences to identify conserved positions.",
    seeAlso: ["MSA tree"],
  },
  {
    term: "MSA tree",
    definition:
      "A phylogenetic tree built from an MSA, showing inferred evolutionary relationships.",
    seeAlso: ["MSA"],
  },
  {
    term: "Operon",
    definition:
      "A cluster of co-transcribed bacterial genes under one promoter.",
  },
  {
    term: "ORF",
    definition:
      "Open Reading Frame — a stretch of DNA from start codon (ATG) to stop codon (TAA/TAG/TGA) that could encode a protein.",
    seeAlso: ["Codon optimization"],
  },
  {
    term: "PCR",
    definition:
      "Polymerase Chain Reaction — amplifies a DNA region using two primers + a heat-stable polymerase.",
    seeAlso: ["Primer", "SDM"],
  },
  {
    term: "Plasmid",
    definition:
      "A small circular DNA molecule, separate from chromosomal DNA, often used to carry genes between organisms or for protein expression.",
    seeAlso: ["Feature", "GenBank"],
  },
  {
    term: "Plate map",
    definition:
      "A visualization of a microplate (96-well, 384-well) showing what's in each well.",
  },
  {
    term: "Primer",
    definition:
      "A short DNA oligo (typically 18-30 nt) used to start DNA synthesis in PCR or sequencing.",
    seeAlso: ["PCR", "Sanger"],
  },
  {
    term: "Provenance",
    definition:
      "A record of where a result came from: which inputs, which operations, which versions, in what order.",
    seeAlso: ["RO-Crate", "ELN"],
  },
  {
    term: "Registered operation",
    definition:
      "A plugin function (read or write) callable from the HTTP bridge or MCP. The full list is in 'MolBio: Help: Registered operations (HTTP/MCP)' (Cmd+P); write operations need 'Allow write access via HTTP bridge' turned on in Settings.",
    seeAlso: ["HTTP bridge", "MCP server"],
  },
  {
    term: "Restriction enzyme",
    definition:
      "A protein that cuts DNA at a specific sequence motif. Used to \"digest\" plasmids into fragments.",
    seeAlso: ["Restriction site", "Ligation", "Golden Gate"],
  },
  {
    term: "Restriction site",
    definition:
      "The short DNA sequence recognized and cut by a restriction enzyme.",
    seeAlso: ["Restriction enzyme", "MCS"],
  },
  {
    term: "RO-Crate",
    definition:
      "Research Object Crate — a JSON-LD spec for packaging research data + metadata + provenance.",
    seeAlso: ["Provenance"],
  },
  {
    term: "Sanger",
    definition:
      "Sanger sequencing — the chain-termination method for reading DNA. Outputs .ab1 trace files with chromatogram peaks.",
    seeAlso: [".ab1", "Primer"],
  },
  {
    term: "Sankey",
    definition:
      "A flow diagram showing magnitude transitions between stages (used here for cloning operations).",
  },
  {
    term: "SDM",
    definition:
      "Site-Directed Mutagenesis — introducing specific point mutations into a DNA sequence, often using PCR with mutagenic primers.",
    seeAlso: ["PCR", "Primer"],
  },
  {
    term: "sgRNA",
    definition:
      "Single guide RNA — the 20nt programmable component that targets Cas9 to a specific DNA site.",
    seeAlso: ["CRISPR"],
  },
  {
    term: "Vector",
    definition:
      "A DNA molecule (often a plasmid) used to carry and replicate a gene of interest. Common backbones: pUC19 (cloning), pET28a (expression).",
    seeAlso: ["Plasmid", "Antibiotic resistance"],
  },
  {
    term: "Workflow dock",
    definition:
      "The action section inside a plasmid panel showing a shortcut to Molecular Workbench, up to three next workflow actions, and Browse all actions… to search the full catalog.",
    seeAlso: ["Plasmid"],
  },
];

const GLOSSARY_START_TERMS = [
  "Plasmid",
  "Feature",
  "Primer",
  "Restriction site",
] as const;

// ── Modal ──────────────────────────────────────────────────────────────────

/**
 * GlossaryModal — plain-English term lookup.
 *
 * Constructed with just an `App`; the entry list is held in module scope so
 * tests can also import it. The modal stays open until the user dismisses
 * it (no auto-close on click — the whole point is browsing).
 */
export class GlossaryModal extends MolBioModal {
  /**
   * Map of normalised-term → its `<details>` element. Used by the "see also"
   * chip handler to expand a target entry's accordion when its link is
   * clicked. Built once during render.
   */
  private detailsByTerm: Map<string, HTMLDetailsElement> = new Map();

  /** All rendered accordion containers, kept so live-filtering can hide/show
   *  them in place without rebuilding the DOM on every keystroke. */
  private entryEls: Array<{ entry: GlossaryEntry; el: HTMLDetailsElement }> = [];

  /** Last-rendered "no results" placeholder, swapped in/out by the filter. */
  private emptyEl: HTMLElement | null = null;

  constructor(app: App) {
    super(app, {
      title: "MolBio Glossary",
      description:
        "Plain-English definitions for jargon you'll see in this plugin.",
      size: "lg",
    });
  }

  onOpen(): void {
    super.onOpen();
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("molbio-glossary-modal");

    // ── Subtitle ──────────────────────────────────────────────────────────
    // We render the description copy as a `<p>` rather than relying on the
    // base class's aria-describedby alone — sighted users need to see it too.
    contentEl.createEl("p", {
      text: "Plain-English definitions for jargon you'll see in this plugin.",
      cls: "molbio-modal-hint",
    });

    // ── Start-here chips ──────────────────────────────────────────────────
    const startWrap = contentEl.createDiv({
      cls: "molbio-glossary-start",
      attr: { "aria-label": "Start with common terms" },
    });
    startWrap.createSpan({
      text: "Start here:",
      cls: "molbio-glossary-start-label",
    });
    for (const term of GLOSSARY_START_TERMS) {
      const chip = startWrap.createEl("button", {
        text: term,
        cls: "molbio-glossary-start-chip",
        attr: { type: "button" },
      });
      chip.addEventListener("click", () => this.jumpToTerm(term));
    }

    // ── Search input ──────────────────────────────────────────────────────
    // Pinned to the top so it stays visible even as the user scrolls the
    // long entry list. Filters by term *or* definition substring so users
    // who don't know the exact term can still find it.
    const searchWrap = contentEl.createDiv({ cls: "molbio-glossary-search" });
    const searchIconEl = searchWrap.createSpan({
      cls: "molbio-glossary-search-icon",
      attr: { "aria-hidden": "true" },
    });
    setIcon(searchIconEl, "search");
    const searchInput = searchWrap.createEl("input", {
      type: "text",
      attr: {
        placeholder: "Search terms or definitions…",
        "aria-label": "Search glossary",
        spellcheck: "false",
      },
      cls: "molbio-glossary-search-input",
    });

    // ── Entry list ────────────────────────────────────────────────────────
    const listEl = contentEl.createDiv({ cls: "molbio-glossary-list" });
    this.detailsByTerm.clear();
    this.entryEls = [];

    for (const entry of GLOSSARY_ENTRIES) {
      const details = listEl.createEl("details", {
        cls: "molbio-glossary-entry",
      }) as HTMLDetailsElement;
      const summary = details.createEl("summary", {
        cls: "molbio-glossary-term",
        text: entry.term,
      });
      // Affordance hint for keyboard users — the `<summary>` is natively
      // focusable, but a visible cursor on the whole row makes click-to-toggle
      // discoverable for mouse users.
      summary.setAttribute("role", "button");

      const body = details.createDiv({ cls: "molbio-glossary-definition" });
      body.createEl("p", { text: entry.definition });

      if (entry.seeAlso && entry.seeAlso.length > 0) {
        // Render see-also as inline chip-like buttons. Clicking expands the
        // referenced entry and scrolls it into view without closing the
        // current entry — common research workflow is "this term mentions
        // that one; show me both side by side".
        const seeAlsoWrap = body.createDiv({
          cls: "molbio-glossary-see-also",
        });
        seeAlsoWrap.createSpan({
          text: "See also: ",
          cls: "molbio-glossary-see-also-label",
        });
        for (const ref of entry.seeAlso) {
          const refBtn = seeAlsoWrap.createEl("button", {
            text: ref,
            cls: "molbio-glossary-see-also-link",
            attr: { type: "button" },
          });
          refBtn.addEventListener("click", () => this.jumpToTerm(ref));
        }
      }

      this.detailsByTerm.set(normaliseTerm(entry.term), details);
      this.entryEls.push({ entry, el: details });
    }

    // ── Live filter wiring ────────────────────────────────────────────────
    searchInput.addEventListener("input", () => {
      this.applyFilter(searchInput.value, listEl);
    });

    // Initial render — empty filter shows everything.
    this.applyFilter("", listEl);

    // Autofocus the search so power users can start typing immediately;
    // matches the keyboard-shortcuts modal's filter behaviour.
    if (typeof window !== "undefined") {
      window.setTimeout(() => searchInput.focus(), 0);
    }
  }

  /**
   * Show/hide entries based on the search string. Matches against both
   * term and definition (case-insensitive substring). When no entries
   * match, render a small empty-state hint so the user knows the modal
   * isn't broken.
   */
  private applyFilter(rawQuery: string, listEl: HTMLElement): void {
    const query = rawQuery.trim().toLowerCase();
    let visibleCount = 0;
    for (const { entry, el } of this.entryEls) {
      const haystack = `${entry.term} ${entry.definition}`.toLowerCase();
      const match = query === "" || haystack.includes(query);
      el.style.display = match ? "" : "none";
      if (match) visibleCount += 1;
      // Collapse hidden accordions so re-showing them doesn't reveal a stale
      // open state from a previous search.
      if (!match) el.removeAttribute("open");
    }

    // Empty-state placeholder for no-match searches.
    if (visibleCount === 0) {
      if (!this.emptyEl) {
        this.emptyEl = listEl.createDiv({
          cls: "molbio-glossary-empty",
          text: "No matching terms. Try a shorter query.",
        });
      }
      this.emptyEl.style.removeProperty("display");
    } else if (this.emptyEl) {
      this.emptyEl.hide();
    }

    // Announce filter results to screen readers so users typing a query
    // know whether anything matched without manually re-reading the list.
    this.announce(
      query === ""
        ? `Showing all ${this.entryEls.length} terms.`
        : `${visibleCount} matching term${visibleCount === 1 ? "" : "s"}.`,
    );
  }

  /**
   * Expand the target accordion (if known) and scroll it into view. Used by
   * the "see also" chips. Silently no-ops on unknown terms — defensive
   * because seed data evolves and we don't want a typo to throw.
   */
  private jumpToTerm(term: string): void {
    const target = this.detailsByTerm.get(normaliseTerm(term));
    if (!target) return;
    target.setAttribute("open", "");
    if (typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
    // Move focus to the target's summary so keyboard users land on the new
    // entry rather than staying on the originating chip.
    const summary = target.querySelector("summary");
    if (summary instanceof HTMLElement) {
      summary.focus();
    }
  }

  onClose(): void {
    this.contentEl.empty();
    this.detailsByTerm.clear();
    this.entryEls = [];
    this.emptyEl = null;
    super.onClose();
  }
}

/**
 * Convenience helper for command registration in main.ts. Keeps the
 * construction site one short line and a stable import target if the
 * modal's constructor ever takes additional context (settings, etc.).
 */
export function openGlossaryModal(app: App): void {
  new GlossaryModal(app).open();
}

// ── Internal helpers ───────────────────────────────────────────────────────

/** Lowercase + trim a term for use as a Map key. Keeps lookups robust to
 *  casing differences between the seed data and `seeAlso` references. */
function normaliseTerm(term: string): string {
  return term.trim().toLowerCase();
}
