# Wiki handbooks and developer reference

The Wiki reads MadCap's `Data/Tocs/toc.js` plus its chunks and Innovasys's
`_toc/c*.js` as data. Import never evaluates those scripts or indexes them as
articles. A missing tree or a link with more than one parent leaves that
source on the existing subject planner. Each document retains its own
citations, image references, permissions and version.

## Existing installations

1. Back up the knowledge database. Apply the standard knowledge migration
   through `065-wiki-source-outline` before starting this build. Migration
   065 adds a table, a nullable ordering field, an index and invalidation
   triggers. It does not parse archives or rewrite page bodies.
2. Preview each original product archive. Run from the repository root.

   ```sh
   npm run knowledge:wiki-outline -- "$KNOWLEDGE_DB_PATH" "$ARCHIVE" "$VERSION"
   ```

   Use the original archive or folder name and internal layout. Books in
   separate archives are identified by the archive name and relative book
   path. Keep the same logical name between editions, changing only the
   version token (e.g. `Lab 21.1.zip` and `Lab 21.3.zip`). The tool
   checks recorded archive provenance, relative path, source SHA-256,
   version, product classification and lifecycle. It skips ambiguous matches
   and documents without a recorded source archive.
   Unlisted pages and non-HTML sources can legitimately remain
   unmatched. An unlisted HTML file whose path and bytes match the source
   loses its obsolete mapping on apply only when the same book's outline
   was successfully parsed. A partial archive preserves links from missing
   or damaged books. Reimporting identical HTML without a recognized
   index also keeps its last verified mapping. Check `warnings` for skipped
   tables of contents.
   If no valid book is available, the command fails before writing.
   The archive needs room for temporary extraction alongside it.
3. To apply the matches, append `--apply`. Repeat for the other editions.
   Each invocation commits the matching public links in one transaction.
   Rerunning an unchanged archive reports zero changes. Neither command
   schedules generation, resumes a job or invokes an inference provider.
4. Open Wiki to refresh the affected directory. Verify the two collections,
   the number of article plans and a sample of authenticated source links.
   Generate selected chapters to review their prose and illustrations before
   starting a larger batch. Existing generated drafts remain accessible
   through their original links. A replacement can hide a draft from a list
   only if the reader sees the replacement and its citations cover the draft.
   Published and manually edited pages are retained.

## How grouping works

The latest edition selects the parent. A previous edition can move within
the same book. Ambiguous mappings and mixed volumes keep the previous
plan. Language, product, module and access boundaries are preserved.
A chapter combines up to 12 previous plans and 40 source documents.
The planner splits long chapters earlier using indexed passage counts and
the evidence budget. A larger existing subject keeps its own plan. A new
subject joining a reviewed chapter keeps its own generation target.
The reading view can present
small subsections together, with the original order and page history.

API members retain their exact declaring type. Short single-edition Form
Designer references with official mappings for every member in one book,
complete passages and no images use a local signature table and cited
source sections. The configured
Wiki provider must still be enabled. Richer articles continue through the
existing illustration, evidence, model and citation pipeline.
