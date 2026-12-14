# Metadata and ELN powerups

MolBio stores notebook metadata in Markdown and uses it to link constructs, inventory, protocol runs, and results.

The tools on this page are MCP tools, and they need **Enable HTTP bridge**. Each one returns its result without writing to the vault, so it works with bridge write access off.

## Capabilities

- Use `molbio_schema_projection_build` to map frontmatter to standard Obsidian Properties and Bases fields. Use `molbio_schema_repair_report` to find missing fields and preview property changes.
- Use `molbio_audit_ledger_append_plan` to prepare a JSONL ledger entry with the actor, inputs, outputs, and hashes. The operation returns updated ledger text. The caller chooses whether to save it.
- Use `molbio_notebook_cell_build` to format sample, material, inventory, protocol, citation, artifact, verification, dataset, and result records for a notebook entry.
- Inventory records store the lot, barcode, storage location, and transaction history. Protocol run records store the protocol version, body checksum, materials, parameters, observations, and results.
- Use `molbio_notebook_export_profile_plan` to prepare RO-Crate, `.eln`, ISA-JSON, or ISA-Tab files. Use `molbio_eln_connector_dry_run` to preview a handoff to an external ELN without contacting it.
- Use `molbio_graph_repair_plan` to preview changes for missing metadata or links. The notebook graph treats linked citations and verification references as reference edges.

See the [notebook schema](notebook-schema.md) and the [MCP tool reference](../mcp-server/README.md).
