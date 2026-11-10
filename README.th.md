# Atlassian Cloud Tools for Copilot

VS Code extension ที่เพิ่ม tool ให้ GitHub Copilot (agent mode) ใช้งาน **Jira Cloud** และ **Confluence Cloud** ได้
รองรับข้อมูลที่ย้ายมาจาก Data Center (DC) แล้ว

English: [README.md](README.md)

## ติดตั้ง
1. `Extensions` → `...` → **Install from VSIX…** → เลือกไฟล์ `atlassian-cloud-tools-<version>.vsix`
2. สร้าง API token ที่ https://id.atlassian.com/manage-profile/security/api-tokens
   (แบบธรรมดา ไม่ใช่แบบ "with scopes")
3. `Ctrl+Shift+P` → **Atlassian Tools: Set API Token** → กรอก site (`https://<company>.atlassian.net`), email และ token
   token เก็บใน VS Code SecretStorage (ไม่อยู่ใน settings.json)
4. (ถ้ามี) ตั้ง `atlassianTools.legacyDcUrls` เป็น URL เก่าของ DC เช่น `["https://jira.company.local", "https://wiki.company.local"]`

ใน Copilot Chat (Agent mode) สามารถอ้างอิง tool ด้วย `#` ได้ เช่น `#jiraIssue ABC-123`, `#confluenceSearch`
tool ที่**เขียนข้อมูล**จะถามยืนยันก่อนทุกครั้ง

## Tools
| Tool | ใช้ทำอะไร | Endpoint |
|---|---|---|
| jira_search_issues | ค้นด้วย JQL | `POST /rest/api/3/search/jql` |
| jira_get_issue | อ่าน issue (description เป็น markdown) + comment ล่าสุด | `GET /rest/api/3/issue/{key}?expand=renderedFields`, `/comment` |
| jira_find_users | หา accountId จากชื่อ/อีเมล | `GET /rest/api/3/user/search` |
| jira_get_transitions | ดู transition ที่ทำได้ | `GET /rest/api/3/issue/{key}/transitions` |
| jira_list_fields | หา id ของ custom field จากชื่อ | `GET /rest/api/3/field` |
| jira_list_projects | รายชื่อ project | `GET /rest/api/3/project/search` |
| jira_add_comment ✎ | เพิ่ม comment (wiki markup) | `POST /rest/api/2/issue/{key}/comment` |
| jira_transition_issue ✎ | เปลี่ยนสถานะ | `POST /rest/api/3/issue/{key}/transitions` |
| jira_create_issue ✎ | สร้าง issue (field ระบุด้วยชื่อได้) | `POST /rest/api/2/issue` |
| confluence_search | ค้นด้วย CQL หรือข้อความ | `GET /wiki/rest/api/search` |
| confluence_get_page | อ่านหน้า/blog จาก id หรือ URL (page, blog, tiny link `/wiki/x/…`): `outline` (สารบัญ+ขนาด), `section` (เฉพาะส่วน), `format` markdown/storage, `version` (version เก่า), `draft` | `GET /wiki/api/v2/pages/{id}?body-format=storage` (ไม่พบ → `/blogposts/{id}`) + render ผ่าน `contentbody/convert/async/view?contentIdContext={id}` |
| confluence_list_children | ลูกโดยตรงทุกชนิด (page, folder, whiteboard, database, embed) แบ่งหน้าด้วย `cursor`; `depth` 2-10 = ทั้ง subtree | `GET /wiki/api/v2/pages/{id}/direct-children` หรือ `/descendants` (ไม่พบ → `/folders/{id}/…`) |
| confluence_get_page_info | ข้อมูลหน้าโดยไม่โหลดเนื้อหา: ancestor (พร้อมชื่อ), label, ประวัติ version | `GET /wiki/api/v2/pages/{id}?include-labels=true`, `/ancestors`, `/versions`, `POST /users-bulk` |
| confluence_get_comments | อ่าน comment ท้ายหน้า + inline comment พร้อม reply (markdown) | `GET /wiki/api/v2/pages/{id}/footer-comments`, `/inline-comments`, `/{kind}-comments/{id}/children` |
| confluence_list_attachments | รายการไฟล์แนบ (ชนิด, ขนาด, version, ลิงก์ดาวน์โหลด) | `GET /wiki/api/v2/pages/{id}/attachments` |
| confluence_list_spaces | รายชื่อ space | `GET /wiki/api/v2/spaces` |
| confluence_edit_page ✎ | **แก้บางส่วน** (replace_text / replace·insert·append·delete section / append / prepend) + `dryRun` + `expectedVersion` | GET storage → splice → validate → `PUT /wiki/api/v2/pages/{id}` |
| confluence_copy_page ✎ | **clone** ฝั่ง server (ไม่ผ่าน model): ทั้งหน้า / เฉพาะบาง section (`keepSections`) / clone แล้วแก้ (`operations`) / ทั้ง tree (`includeChildren`) — attachment, label ตามไปด้วย; `dryRun` ได้ | `POST /wiki/rest/api/content/{id}/copy` (body override), `…/pagehierarchy/copy` + `longtask` |
| confluence_create_page ✎ | สร้างหน้า (markdown หรือ storage); `draft` = ยังไม่ publish, `liveDoc` = live doc | `POST /wiki/api/v2/pages` (`status: draft` / `subtype: live`) |
| confluence_create_content ✎ | สร้าง folder / whiteboard / database เปล่า | `POST /wiki/api/v2/folders`, `/whiteboards`, `/databases` |
| confluence_update_page ✎ | เขียนทับทั้งหน้า (ใช้เมื่อจะ rewrite ทั้งหมดเท่านั้น); `publish` = publish draft | `PUT /wiki/api/v2/pages/{id}` |
| confluence_add_comment ✎ | comment ท้ายหน้า / reply (`parentCommentId`) / inline comment บนข้อความ (`inlineText`) | `POST /wiki/api/v2/footer-comments`, `/inline-comments` |
| confluence_set_labels ✎ | เพิ่ม/ลบ label | `POST` / `DELETE /wiki/rest/api/content/{id}/label` |
| confluence_move_page ✎ | ย้ายหน้า (พร้อมลูก) ไปใต้หน้า/folder อื่น หรือเรียงก่อน/หลังหน้าอื่น | `PUT /wiki/rest/api/content/{id}/move/{position}/{targetId}` |
| confluence_restore_version ✎ | ย้อนกลับไป version เก่า (บันทึกเป็น version ใหม่ ประวัติไม่หาย) | `POST /wiki/rest/api/content/{id}/version` |
| confluence_upload_attachment ✎ | อัปโหลดไฟล์ในเครื่องเป็นไฟล์แนบ (ชื่อซ้ำ = version ใหม่) | `PUT /wiki/rest/api/content/{id}/child/attachment` |
| confluence_archive_page ✎ | archive หน้า (ย้อนกลับผ่าน API ไม่ได้ ต้องทำใน UI) | `POST /wiki/rest/api/content/archive` + `longtask` |
| confluence_delete_content ✎ | ลบลงถังขยะ: page, blog post, folder, whiteboard, database, embed (ไม่ purge); `draft` = ลบ draft ถาวร | `DELETE /wiki/api/v2/{type}/{id}` |
| atlassian_resolve_link | แปลงลิงก์ DC/Cloud → object บน Cloud | Jira key / CQL by title |

✎ = เขียนข้อมูล (มีหน้าจอยืนยัน)

## หน้า Confluence ขนาดใหญ่ (สำหรับ agent)
- อ่าน: `outline=true` ก่อน → อ่านเฉพาะ `section="s3"` (ไม่ต้องโหลดทั้งหน้าเข้า context)
- หน้าใหญ่มาก (ทดสอบแล้วถึง ~1 MB / 1,300 heading / 3,000 macro): outline เลือกระดับ heading ให้อัตโนมัติ, เจาะลึกด้วย `outlineUnder`, กรองด้วย `headingContains`, แบ่งหน้าด้วย `outlineOffset`
- ผลลัพธ์ส่งกลับเต็มเสมอ ไม่ตัด body ขนาดใหญ่ส่งเป็น text part แยก Copilot จึงบันทึกลงไฟล์แล้วอ่านทีละช่วงเอง (`chat.agent.largeToolResultsToDisk`, ผลลัพธ์เกิน 8 KB) ส่วน `atlassianTools.maxChars` (ค่าเริ่มต้น `0` = ไม่จำกัด) ใช้ตั้งเพดานกลับมาสำหรับ client ที่ทำแบบนี้ไม่ได้
- ข้อความที่คัดลอกมาจากผลลัพธ์ที่ถูกตัด (มี marker บอกการตัด) จะถูกปฏิเสธตอนเขียน หน้าที่อ่านไม่ครบจึงเขียนทับหน้าเต็มไม่ได้
- แก้: `confluence_edit_page` ส่งเฉพาะส่วนที่เปลี่ยน ส่วนอื่น (macro, layout, embed) คงเดิมทุก byte
- เนื้อหาใหม่เขียนเป็น markdown ได้ (code block → code macro) หรือ `contentFormat: "storage"` สำหรับ XHTML/macro
- section จบที่ heading ระดับเดียวกัน/สูงกว่าถัดไป หรือที่ layout/panel ที่มี heading ระดับนั้นอยู่ข้างใน (section จะไม่กลืน layout)
- `dryRun: true` ให้ Confluence ตรวจ XHTML จริงโดยไม่บันทึก; `expectedVersion` กันเขียนทับงานคนอื่น

## Clone หน้า Confluence
- หน้าใหญ่แค่ไหนก็ได้ (ทดสอบ ~1 MB / 3,000 macro: ~9 วินาที) เพราะ copy ฝั่ง Confluence เนื้อหาไม่ผ่าน chat
- รูป/ไฟล์แนบยังแสดงได้บนหน้าใหม่ (`copyAttachments` = true โดย default)
- `keepSections` + `operations` ใช้ทำ “หน้าใหม่จากบางส่วนของหน้าเดิม” เช่น release note ฉบับใหม่ แล้วเปลี่ยนเลข version ในขั้นเดียว
- ชื่อซ้ำ: Confluence เติม “ (2)” ให้เอง (tool แจ้งชื่อจริงกลับมา)
- copy ทั้ง tree ทำงานแบบ background task; ถ้ายังไม่เสร็จ เรียกซ้ำด้วย `taskId`

## Version, draft, comment, การลบ (พฤติกรรมที่ทดสอบกับ Cloud แล้ว)
- ดู version จาก `confluence_get_page_info` → อ่านเนื้อหา version นั้นด้วย `confluence_get_page version=N` → ย้อนด้วย `confluence_restore_version`
- draft อยู่ที่ version 1 เสมอ; `confluence_edit_page` / `confluence_update_page` บน draft จะยังเป็น draft จนกว่าจะส่ง `publish: true`
- inline comment ต้องระบุข้อความตามที่เห็นบนหน้า (`inlineText`); ถ้าข้อความซ้ำหลายที่ใช้ `inlineOccurrence`; ข้อความใน code block ใส่ comment ไม่ได้
- label ห้ามมีช่องว่าง (Confluence จะแยกเป็นหลาย label เอง tool จึงปฏิเสธก่อน)
- ลบหรือ archive หน้าที่มีลูก: ลูก**ไม่**ถูกลบ/archive ตาม แต่ขยับขึ้นไปอยู่ใต้ parent ของหน้านั้น
- `confluence_delete_content` ย้ายลงถังขยะเท่านั้น (กู้คืนได้ใน UI) ยกเว้น draft ที่ลบถาวร จึงต้องส่ง `draft: true` ยืนยัน
- เนื้อหาใน whiteboard และ database อ่าน/แก้ผ่าน API ไม่ได้ (สร้าง, ย้าย, ลบได้อย่างเดียว)

## ข้อควรรู้หลังย้าย DC → Cloud (tool จัดการเรื่องเหล่านี้ให้แล้ว)
- **Jira issue key ใช้ต่อได้** แต่ username ใช้ไม่ได้แล้ว ต้องใช้ accountId (`jira_find_users`, `currentUser()`)
- **Custom field id เปลี่ยน** → ใช้ชื่อ field แทน (`extraFields`, `fields`) ระบบจะแปลงเป็น id ให้
- **Confluence page id เปลี่ยน** → ลิงก์ `/display/SPACE/Title` หาให้ได้จาก space+title; ลิงก์ `viewpage.action?pageId=` ต้องรู้ชื่อหน้า
- Jira Cloud ไม่รับ JQL ที่ไม่มีเงื่อนไข (unbounded) ต้องใส่ project / วันที่

## พัฒนา
```
npm install
npm test             # unit test ของการแก้ storage (offline)
# e2e จริง (สร้างหน้าทดสอบใหญ่ + แก้จริง): ATL_SITE, ATL_CRED_FILE, E2E_PARENT, E2E_ACCOUNT, E2E_SECTIONS
npm run e2e
E2E_BIG_PAGE=<id หน้าใหญ่> npm run e2e:copy   # ทดสอบ clone (สร้างหน้าใน site จริง)
npm run build        # bundle + สร้าง contributes.languageModelTools จาก src/core/tools.ts
npm run package      # ได้ไฟล์ .vsix
npm run release      # สร้าง tag v<version>, push และออก GitHub release พร้อมแนบ .vsix (ต้องมี gh)
# smoke test กับ site จริง (อ่านอย่างเดียว เว้นแต่ SMOKE_WRITE=1)
ATL_SITE=https://x.atlassian.net ATL_CRED_FILE=cred.txt SMOKE_CASES='[["jira_list_projects",{}]]' node dist/smoke.js
```
เพิ่ม tool ใหม่: เพิ่ม object ใน `TOOLS` (`src/core/tools.ts`) แล้ว `npm run build` (manifest จะถูกสร้างใหม่ให้เอง)

## License
MIT โปรเจกต์นี้ไม่ได้เกี่ยวข้องหรือได้รับการรับรองจาก Atlassian หรือ GitHub
