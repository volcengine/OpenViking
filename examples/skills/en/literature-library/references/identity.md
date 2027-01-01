# Verify a source's identity, version, and provenance

When a title or identifier matches, ask: **Is this the same subject, the same work, or the same version of the work?** A study protocol, a results paper, and a review may all mention the same study registration number. They are still three distinct documents.

## Decide what to do with a match

1. Define the unit you are counting for this library: an article, a particular edition of a book, a specification, an annual report, or a data release. Record the source and version separately. A different language, download URL, or chapter match does not by itself establish a new work.
2. Search the target library by title, aliases, and identifiers labeled by type. Inspect the candidate's own title page, credits, edition statement, or release notes. An identifier in its bibliography identifies a cited item, not the candidate itself. Preserve the original identifier. For DOI searches, you can strip `doi:` or the resolver prefix and lowercase the DOI. For arXiv, search by the base ID but keep `vN` for version comparisons.
3. Choose an action based on the evidence:
   - **Same version, full text verified:** Return the existing URI. If you found it through a new channel, add only the source information.
   - **Same version, bibliographic record only:** Once you obtain a copy authorized for inclusion, add the full text and update the record.
   - **Same work, different version:** Store the version separately only if the publisher, another authoritative source, or the author explicitly identifies the relationship and the library needs this version.
   - **Independent work:** Add it as a new item if it is in scope and you have checked for duplicates.
   - **Conflicting or insufficient evidence:** Keep the candidates and note one piece of evidence to check next. Do not overwrite or upload anything.

## What to check by source type

Use these as leads to investigate, not automatic rules for merging records.

| Source | Inspect and compare | Common mistakes |
|---|---|---|
| Academic articles and clinical research | Check authors, title, document identifier, and version. Keep study registration numbers separate. For guidelines, also check the issuing organization, applicable region, update date, and version. | Multiple reports from one study may be independent publications. A guideline, its summary, and a commentary are not substitutes for one another. Link correction and retraction notices without overwriting the original. |
| Humanities works, translations, and book chapters | Check author, translator, language, title page, edition, and publisher. An ISBN identifies a specific publication; chapters also need a title, chapter author, and page range. | Print and electronic editions may have different ISBNs. Do not merge texts by different translators. Link translations, readers' guides, and originals with explicit relationships. |
| Engineering standards, laws, and policy documents | Check issuer, jurisdiction or region, official number, and revision or corrigendum number. Verify effective, supersession, and repeal dates against the issuer's records. | Do not merge records because different issuers use the same number or different jurisdictions use the same title for old and new versions. Repeal is not a reason to remove a historical record. For a current-only library, verify status as of the specified date. |
| Industry reports, social surveys, and statistical releases | Check the issuing organization, report or series number, reporting or survey period, geography, indicator definition, units, release date, release batch, and corrections. | A stable URL can switch from preliminary to revised figures. Compare releases, not just URLs. The same period may have several reports; figures with different definitions are not directly comparable. |
| Published patent documents, archival materials, and datasets | For patents, check the authority, publication number, and kind code. For archives, check the repository or collection, fonds, and archival reference. For datasets, check the publisher and version or snapshot. | Publications in different jurisdictions are distinct even within one patent family. Catalog entries and dataset descriptions are not the underlying materials. If you read only the description, record only the description. |
| Museum collections and prints | Check the institution and object or accession number. Distinguish alternate titles, series membership, descriptions of the front and back, and digital images. | Search by alternate title, but do not treat a series title as an alias for an individual item. A thumbnail, a high-resolution image, and a catalog record do not make three objects. When studying a particular impression, do not merge by title alone. |

A DOI is not required. If no reliable identifier exists, search using a combination of creator, title, date, region, and edition, then verify against the issuer or collection catalog. Matching fields narrow the candidates; neither field agreement nor a similarity score proves identity.

**When a DOI is available, separate three checks. Registration metadata is not full text.**

1. **Identifier:** A 404 means only that the queried endpoint did not find it. If needed, use `https://doi.org/ra/<DOI>` to identify the registration agency, query its service, and check the title, responsible party, and object type. Keep unverified candidates pending rather than discarding them on a 404 alone.
2. **Version:** Software and datasets may have both a project DOI and a DOI for a specific release. Check the registration record for `HasVersion` / `IsVersionOf`, the direction of the relationship, and the version number. The project DOI groups releases; it does not establish that the latest version was used. Distinct release DOIs do not necessarily mean unrelated projects.
3. **Content:** The same DOI can return citation JSON, a publisher's landing page, or a full-text file. First check the target library for the same version. A bibliographic task does not require downloading the text. If full text is required, follow the publisher's page and verify both the content and permission to use it. An HTTP 200, a filename extension, or a PDF header does not verify the text. These three representations are not three publications.

Decide which level the library needs to preserve in the following cases:

- **Articles, publication venues, and software:** An ISSN identifies a journal and its medium, not individual articles. A paper DOI in software citation instructions identifies the recommended article, not a software version. For reproducibility, check the package name, publisher, version, and distribution file used. Finding the paper does not mean you obtained the software or that the paper used that release.
- **Laws at a point in time:** Ask whether the user needs the text *published by* a date or *in force on* that date. For the latter, check the jurisdiction, specific provisions, effective period, and transitional arrangements. A successful status from an official link with no readable content is a lead, not proof of legal effect.
- **Multiple URLs for a standard:** If the issuer's series page and version page explicitly point to the same dated specification, deduplicate by that fixed version and keep both discovery links. For historical work, open the specified edition rather than substituting today's latest version.
- **Multiple book formats:** Count works, edited editions, and downloadable files separately. EPUB and HTML copies of the same book are not automatically two editions. If studying a particular editor's notes, inspect the edition statement and notes even if the library already has the original work under the same title.
- **Chapters in the same book:** An ISBN identifies the containing publication; it cannot establish a duplicate chapter on its own. Keep the full chapter DOI (case may be normalized; never truncate the suffix), chapter title, and page range for that edition. If the library has a readable book, check whether it contains the chapter and, if so, link to its location rather than uploading it again. A chapter title in a bibliography or table of contents is not the chapter text.
- **Companion documents in a standards family:** Documents can share an issuer, version number, and publication date yet be different specifications. Compare their official titles and the issuer's fixed version URLs. Distinguish the main specification, a companion document, and another link to the same document. Publication on the same day does not imply supersession.
- **Similar statistical indicator names with blank units:** Preserve the blank. Check the official indicator name and definition for the price basis, reference year, and unit; cite the field that supports each finding. Current-price and constant-price series can share a topic, but do not use one to fill missing years in the other. Indicator definitions are not annual observations.
- **Multiple endpoints for one observation:** Keep each request URL as a source, but match observations by issuer, indicator, region code in the response, period, and other required dimensions. If a new release changes the value for the same observation key, preserve the revision. Do not count by URL or combine values from different years by omitting the period.

## Leave an audit trail

For each decision, record the candidate source and locator, matching library URI, unit counted, decision, original values supporting it, version, and processing batch. Page numbers, clauses, citation anchors, and spreadsheet cells locate evidence; they do not establish identity across sources. A single page may contain multiple citations: record each target, version, and locator separately. Keep dates of public disclosure, publication, entry into force, revision, and collection separate from one another and from the statistical period. If only the year and month are known, do not invent a day.

If you later discover an incorrect merge, first list the affected versions, aliases, citations, and subtopics. Record the correction and preserve the old access points. Do not remove earlier evidence to hide a contradiction.
