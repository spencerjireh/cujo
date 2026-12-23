# Cujo docs

The design of record. The code follows these docs; a design change lands here
first. For what Cujo is and how to run it, see the [top-level README](../README.md).

- [architecture.md](architecture.md) — the components, the trust boundary, every
  crossing, the block and the dismissal, and the deployment.
- [spec.md](spec.md) — the contracts the code follows, numbered 1 to 12. Current
  rules only; each cites the decisions behind it.
- [decisions.md](decisions.md) — every load-bearing choice, indexed, in a short
  template: status, decision, why, rejected options, references.
- [decisions-archive.md](decisions-archive.md) — the full text of the entries a
  later decision fully reversed.
- [gate/](gate/README.md) — where Cujo is going (decision 180): the review
  gate in five short pages, one per idea. Nothing on them runs yet.
- [contracts/](contracts/) — the canonical examples the tests check: the check
  report, a verdict, and a plugin output.
- [../brand/brand.md](../brand/brand.md) — the brand: logo, palette, type, voice,
  and how the UI, README, and video use them.
