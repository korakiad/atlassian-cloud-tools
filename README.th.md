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
| confluence_get_comments | อ่าน comment ท้ายหน้า + inline comment พร้อม reply รวมถึง reply ของ reply (markdown) | `GET /wiki/api/v2/pages/{id}/footer-comments`, `/inline-comments`, `/{kind}-comments/{id}/children` |
| confluence_list_attachments | รายการไฟล์แนบ (ชนิด, ขนาด, version, ลิงก์ดาวน์โหลด) | `GET /wiki/api/v2/pages/{id}/attachments` |
| confluence_list_spaces | รายชื่อ space | `GET /wiki/api/v2/spaces` |
| confluence_edit_page ✎ | **แก้บางส่วน** (replace_text / replace·insert·append·delete section / append / prepend) + `dryRun`; ต้องส่ง `expectedVersion` เสมอ (draft ต้องส่ง `expectedLastModified` ด้วย); ผลลัพธ์บอกว่าการแก้ทำให้อะไรหายไป | GET storage → splice → validate → `PUT /wiki/api/v2/pages/{id}` |
| confluence_copy_page ✎ | **clone** ฝั่ง server (ไม่ผ่าน model): ทั้งหน้า / เฉพาะบาง section (`keepSections`) / clone แล้วแก้ (`operations`) / ทั้ง tree (`includeChildren`) — attachment, label ตามไปด้วย; `dryRun` ได้ | `POST /wiki/rest/api/content/{id}/copy` (body override), `…/pagehierarchy/copy` + `longtask` |
| confluence_create_page ✎ | สร้างหน้าเป็น **draft ที่ยังไม่ publish** (markdown หรือ storage); คุณเป็นคนกด publish ใน Confluence | `POST /wiki/api/v2/pages` (`status: draft`) |
| confluence_create_content ✎ | สร้าง folder / whiteboard / database เปล่า | `POST /wiki/api/v2/folders`, `/whiteboards`, `/databases` |
| confluence_update_page ✎ | **เปลี่ยนชื่อหน้า** (ส่ง `title` ไม่ส่ง `body`: เนื้อหาคงเดิม) หรือเขียนทับทั้งหน้า (ใช้เมื่อจะ rewrite ทั้งหมดเท่านั้น; body ว่างถูกปฏิเสธ); ต้องส่ง `expectedVersion` เสมอ; draft ยังคงเป็น draft | `PUT /wiki/api/v2/pages/{id}` |
| confluence_add_comment ✎ | comment ท้ายหน้า / reply (`parentCommentId`) / inline comment บนข้อความ (`inlineText`) | `POST /wiki/api/v2/footer-comments`, `/inline-comments` |
| confluence_set_labels ✎ | เพิ่ม/ลบ label | `POST` / `DELETE /wiki/rest/api/content/{id}/label` |
| confluence_move_page ✎ | ย้ายหน้า (พร้อมลูก) ไปใต้หน้า/folder อื่น หรือเรียงก่อน/หลังหน้าอื่น | `PUT /wiki/rest/api/content/{id}/move/{position}/{targetId}` |
| confluence_restore_version ✎ | ย้อนกลับไป version เก่า (บันทึกเป็น version ใหม่ ประวัติไม่หาย) | `POST /wiki/rest/api/content/{id}/version` |
| confluence_upload_attachment ✎ | อัปโหลดไฟล์ในเครื่องเป็นไฟล์แนบ (ชื่อซ้ำ = version ใหม่) | `PUT /wiki/rest/api/content/{id}/child/attachment` |
| atlassian_resolve_link | แปลงลิงก์ DC/Cloud → object บน Cloud | Jira key / CQL by title |

✎ = เขียนข้อมูล (มีหน้าจอยืนยัน)

## สิ่งที่คุณต้องทำเอง
- **การ publish** `confluence_create_page` สร้างได้แค่ draft ที่ยังไม่ publish แล้วส่งลิงก์กลับมา ให้เปิดใน Confluence ตรวจ แล้วกด Publish เอง ไม่มี tool ไหน publish draft ได้ และสร้าง live doc ไม่ได้ (เพราะไม่มีขั้น draft) ข้อยกเว้นของ draft คือ `confluence_copy_page`: หน้าที่ copy เป็นหน้าที่ publish แล้วทันทีที่สร้าง รวมถึงหน้าที่แก้ด้วย `keepSections` / `operations`
- **การลบและ archive** ไม่มี tool สำหรับสองอย่างนี้ ให้ทำใน Confluence
- tool ✎ ตัวอื่นทั้งหมด (แก้หรือเขียนทับหน้าที่ publish แล้ว, comment, label, ย้าย, copy, restore, upload และ tool ฝั่ง Jira) มีผลทันทีที่คุณกดยืนยันในหน้าจอยืนยัน

## กลไกป้องกัน
- `confluence_edit_page` และ `confluence_update_page` ต้องส่ง `expectedVersion` เสมอ ถ้าหน้าเปลี่ยนหลังจากที่อ่าน การเขียนจะถูกปฏิเสธและ agent ต้องอ่านใหม่ เพราะ section id (`s3`) ใช้ได้กับ version เดียว ภายใน call เดียว section id หมายถึง section ของหน้าตามที่อ่านมาเสมอ แม้จะมี operation ก่อนหน้าใน call นั้น และผลลัพธ์จะบอกเมื่อการแก้ทำให้ id เปลี่ยน
- คำตอบที่ไม่ได้มาจาก Atlassian API (redirect, หน้า sign-in หรือหน้าของ proxy, อะไรก็ตามที่ไม่ใช่ JSON) จะถูกรายงานเป็น error ไม่ถูกอ่านเป็นหน้าว่าง และไม่ตาม redirect
- หน้าที่ตอบกลับมาโดยไม่มี body ที่ขอไว้ถือเป็น error จึงเขียนทับเหมือนเป็นหน้าว่างไม่ได้
- หลังบันทึก คำตอบต้องเป็นหน้าเดิมที่ version ที่ส่งไป ไม่อย่างนั้นจะรายงานว่าไม่ทราบผล แทนที่จะตอบ `ok`
- **Draft** draft ที่ยังไม่ publish อยู่ที่ version 1 เสมอและไม่มีประวัติ การเขียนลง draft จึงต้องส่ง `expectedLastModified` (ค่า `lastModified` จากการอ่าน) ด้วย ถ้า draft ถูกบันทึกระหว่างนั้น ไม่ว่าคุณพิมพ์ใน editor หรือมี call อื่น การเขียนจะถูกปฏิเสธ
- **Draft ของหน้าที่ publish แล้ว** (`draft=true`) มีไว้อ่านอย่างเดียว การอ่านแบบนี้ไม่มี version จึงเอาไปเป็นฐานของการแก้ไม่ได้ และการแก้จะไม่ไปลงผิดหัวข้อบนหน้าที่ publish แล้ว
- **ถังขยะและ archive** หน้าที่อยู่ในถังขยะหรือ archive จะไม่ถูกเขียน เพราะการบันทึกจะดึงหน้าที่ลบแล้วกลับมาในโครงสร้างหน้าโดยไม่มีการแก้นั้น ตอนอ่านหน้าแบบนี้ผลลัพธ์จะบอกว่าเป็นหน้าอะไร
- **ลิงก์ของไซต์อื่น** (Cloud ไซต์อื่น หรือ Data Center เดิม) ถูกปฏิเสธ เพราะเลขหน้าในลิงก์เป็นคนละหน้าบนไซต์นี้
- **เปลี่ยนชื่อ** เปลี่ยนเฉพาะ title; body ว่างถูกปฏิเสธ แทนที่จะบันทึกเป็นหน้าเปล่า
- **แทนที่ทุกจุด** (`replace_text` กับ `all`) เปลี่ยนข้อความบนหน้า ไม่แตะชื่อไฟล์แนบและที่อยู่ลิงก์ เว้นแต่ตั้ง `includeAttributes`; ผลลัพธ์บอกว่าข้ามอะไรไป
- **สิ่งที่การแก้ทำให้หายไป** อยู่ในผลลัพธ์ (`removed`): macro, รูป, @mention, task, ตาราง, ลิงก์หน้า และหัวข้อที่หายไปหลังการแก้

## ข้อควรรู้ก่อนเชื่อผลลัพธ์
ข้อจำกัดเหล่านี้มาจาก Confluence หรือจากโปรแกรม chat เครื่องมือแก้ให้ไม่ได้ ผู้ใช้จึงต้องรู้ไว้เอง (ตรวจกับ Confluence Cloud เมื่อ 2026-11-30)

การอ่าน
- **Markdown เก็บได้** ตาราง (ช่องที่ merge จะถูกซ้ำในทุกแถว/คอลัมน์ที่มันครอบ), ข้อความขีดฆ่า (`~~เดิม~~`), สถานะช่องติ๊ก (`- [x]`), code block, ลิงก์ และ mention **แต่เก็บไม่ได้** สีตัวอักษรและ highlight: ความหมายแบบ "ตัวแดง = ห้ามใช้" จะหายไป
- **เนื้อหาที่ Confluence มาเติมใน browser ไม่อยู่ในสิ่งที่อ่านได้** Jira issue macro ได้แค่เลข issue (ไม่มีชื่อเรื่องและสถานะ) รายการหน้าลูก (child pages) ไม่ได้อะไรเลย whiteboard, database และเนื้อหาในไฟล์แนบ (PDF, Excel, Word) ก็อ่านไม่ได้ ส่วนรูปอ่านได้แค่ชื่อไฟล์
- **งานที่ยังไม่ publish** การอ่านได้ฉบับที่ publish แล้วเสมอ ถ้ามีคนแก้ค้างใน editor ผลลัพธ์จะบอก (`unpublishedChanges`) และอ่านของค้างได้ด้วย `draft=true` การตรวจนี้อาศัยค่าที่ Confluence ไม่ได้ระบุในเอกสาร ถ้า Confluence เลิกส่งค่านี้ คำเตือนจะหายไปเฉย ๆ
- **หน้ายาว** ผลลัพธ์เกิน 8 KB Copilot จะบันทึกลงไฟล์แล้วอ่านทีละช่วง เครื่องมือส่งให้ครบทั้งหน้า แต่มองไม่เห็นว่า model อ่านไฟล์นั้นไปถึงไหน หน้ายาวให้สั่งอ่านทีละหัวข้อ
- **สิทธิ์** เครื่องมือเห็นเท่าที่บัญชีของคุณเห็น หน้าที่คุณเปิดไม่ได้จะถูกรายงานว่าไม่พบ และการค้นหาอาจตามหลังการแก้ไขไม่กี่วินาที

การเขียน
- **Draft ที่เปิดค้างใน editor** ข้อความที่พิมพ์ไปถึง API ของ Confluence ช้ากว่าที่เห็นบนจอ และการตรวจ draft เป็นแบบ "อ่าน เทียบ แล้วบันทึก" ไม่ใช่ขั้นเดียว ก่อนสั่งแก้ draft ให้หยุดพิมพ์สักครู่หรือปิด tab ของ editor ก่อน draft ไม่มีประวัติ ของที่ถูกเขียนทับกู้คืนไม่ได้
- **หน้าที่ publish แล้วและมีคนกำลังแก้** การแก้ของเครื่องมือไปลงที่ฉบับ publish ส่วน draft ที่ค้างใน editor ไม่ได้รับการแก้นั้น เมื่อคนนั้นกด publish การแก้ของเครื่องมืออาจถูกทับ ผลลัพธ์จะเตือน (`unpublishedChanges`) ให้ publish งานที่ค้างก่อน
- **เขียนใหม่จาก markdown ทำให้ของ rich หาย** markdown เขียน macro, รูป, @mention และลิงก์หน้าไม่ได้ หัวข้อที่ agent เขียนใหม่จากการอ่านแบบ markdown จึงเสียของพวกนี้ ผลลัพธ์จะบอกรายการ (`removed`) แต่หน้าจอยืนยันแสดงแค่ต้นข้อความใหม่ ไม่แสดงสิ่งที่จะหาย หน้าที่ publish แล้วย้อนกลับได้ (`confluence_restore_version`) ส่วน draft ย้อนไม่ได้
- **`@ชื่อ` ในข้อความใหม่เป็นข้อความธรรมดา** ไม่มีใครได้รับแจ้งเตือน mention จริงต้องเขียนเป็น storage format พร้อม account id ของคนนั้น
- **อัปโหลดไฟล์ชื่อซ้ำ** จะกลายเป็น version ใหม่ของไฟล์แนบเดิม ทุกที่ที่แสดงไฟล์นั้นจะแสดงไฟล์ใหม่ (ผลลัพธ์บอก `replaced`)
- **หน้าที่ copy ถูก publish ทันที** (ดูข้างบน) ด้วยเนื้อหา ณ ตอนนั้น

## หน้า Confluence ขนาดใหญ่ (สำหรับ agent)
- อ่าน: `outline=true` ก่อน → อ่านเฉพาะ `section="s3"` (ไม่ต้องโหลดทั้งหน้าเข้า context)
- หน้าใหญ่มาก (ทดสอบแล้วถึง ~1 MB / 1,300 heading / 3,000 macro): outline เลือกระดับ heading ให้อัตโนมัติ, เจาะลึกด้วย `outlineUnder`, กรองด้วย `headingContains`, แบ่งหน้าด้วย `outlineOffset`
- ผลลัพธ์ส่งกลับเต็มเสมอ ไม่ตัด body ขนาดใหญ่ส่งเป็น text part แยก Copilot จึงบันทึกลงไฟล์แล้วอ่านทีละช่วงเอง (`chat.agent.largeToolResultsToDisk`, ผลลัพธ์เกิน 8 KB) ส่วน `atlassianTools.maxChars` (ค่าเริ่มต้น `0` = ไม่จำกัด) ใช้ตั้งเพดานกลับมาสำหรับ client ที่ทำแบบนี้ไม่ได้
- ข้อความที่คัดลอกมาจากผลลัพธ์ที่ถูกตัด (มี marker บอกการตัด) จะถูกปฏิเสธตอนเขียน หน้าที่อ่านไม่ครบจึงเขียนทับหน้าเต็มไม่ได้
- แก้: `confluence_edit_page` ส่งเฉพาะส่วนที่เปลี่ยน ส่วนอื่น (macro, layout, embed) คงเดิมทุก byte
- เนื้อหาใหม่เขียนเป็น markdown ได้ (code block → code macro; รายการ `- [ ]` → task list จริง) หรือ `contentFormat: "storage"` สำหรับ XHTML/macro
- section จบที่ heading ระดับเดียวกัน/สูงกว่าถัดไป หรือที่ layout/panel ที่มี heading ระดับนั้นอยู่ข้างใน (section จะไม่กลืน layout)
- `dryRun: true` ให้ Confluence ตรวจ XHTML จริงโดยไม่บันทึก; `expectedVersion` (ต้องส่งเสมอ) กันเขียนทับงานคนอื่น

## Clone หน้า Confluence
- หน้าใหญ่แค่ไหนก็ได้ (ทดสอบ ~1 MB / 3,000 macro: ~9 วินาที) เพราะ copy ฝั่ง Confluence เนื้อหาไม่ผ่าน chat
- รูป/ไฟล์แนบยังแสดงได้บนหน้าใหม่ (`copyAttachments` = true โดย default)
- `keepSections` + `operations` ใช้ทำ “หน้าใหม่จากบางส่วนของหน้าเดิม” เช่น release note ฉบับใหม่ แล้วเปลี่ยนเลข version ในขั้นเดียว section id ใน `operations` เป็นของหน้าต้นฉบับ ถ้าไม่อยู่ในหัวข้อที่เก็บไว้จะถูกปฏิเสธ
- ชื่อซ้ำ: Confluence เติม “ (2)” ให้เอง (tool แจ้งชื่อจริงกลับมา)
- copy ทั้ง tree ทำงานแบบ background task; ถ้ายังไม่เสร็จ เรียกซ้ำด้วย `taskId`

## Version, draft, comment (พฤติกรรมที่ทดสอบกับ Cloud แล้ว)
- ดู version จาก `confluence_get_page_info` → อ่านเนื้อหา version นั้นด้วย `confluence_get_page version=N` → ย้อนด้วย `confluence_restore_version`
- draft อยู่ที่ version 1 เสมอ `expectedVersion` จึงบอกไม่ได้ว่า draft ถูกแก้ไปหรือยัง แต่เวลาที่บันทึกล่าสุดบอกได้ การเขียนลง draft จึงต้องส่งค่านี้ (`expectedLastModified`); `confluence_edit_page` / `confluence_update_page` บน draft จะยังเป็น draft
- inline comment ต้องระบุข้อความตามที่เห็นบนหน้า (`inlineText`); ถ้าข้อความซ้ำหลายที่ใช้ `inlineOccurrence`; ข้อความใน code block ใส่ comment ไม่ได้
- label ห้ามมีช่องว่าง (Confluence จะแยกเป็นหลาย label เอง tool จึงปฏิเสธก่อน)
- เนื้อหาใน whiteboard และ database อ่าน/แก้ผ่าน API ไม่ได้ (สร้างและย้ายได้อย่างเดียว)

## ข้อควรรู้หลังย้าย DC → Cloud (tool จัดการเรื่องเหล่านี้ให้แล้ว)
- **Jira issue key ใช้ต่อได้** แต่ username ใช้ไม่ได้แล้ว ต้องใช้ accountId (`jira_find_users`, `currentUser()`)
- **Custom field id เปลี่ยน** → ใช้ชื่อ field แทน (`extraFields`, `fields`) ระบบจะแปลงเป็น id ให้
- **Confluence page id เปลี่ยน** → ลิงก์ `/display/SPACE/Title` หาให้ได้จาก space+title; ลิงก์ `viewpage.action?pageId=` ต้องรู้ชื่อหน้า
- Jira Cloud ไม่รับ JQL ที่ไม่มีเงื่อนไข (unbounded) ต้องใส่ project / วันที่

## พัฒนา
```
npm install
npm test             # unit test (offline): การแก้ storage; client และ tool ที่เขียนข้อมูล ทดสอบกับ fetch จำลอง
# e2e จริง (สร้างหน้าทดสอบใหญ่ + แก้จริง): ATL_SITE, ATL_CRED_FILE, E2E_PARENT, E2E_ACCOUNT, E2E_SECTIONS
npm run e2e
E2E_BIG_PAGE=<id หน้าใหญ่> npm run e2e:copy   # ทดสอบ clone (สร้างหน้าใน site จริง)
npm run e2e:draft    # ทดสอบว่าแก้หน้าที่ publish แล้วเป็น draft ผ่าน REST ได้ไหม (สร้างหน้าทดสอบ 1 หน้า; ตัวเลือกดูใน test/e2e-draft.ts)
npm run build        # bundle + สร้าง contributes.languageModelTools จาก src/core/tools.ts
npm run package      # ได้ไฟล์ .vsix
npm run release      # สร้าง tag v<version>, push และออก GitHub release พร้อมแนบ .vsix (ต้องมี gh)
# smoke test กับ site จริง (อ่านอย่างเดียว เว้นแต่ SMOKE_WRITE=1)
ATL_SITE=https://x.atlassian.net ATL_CRED_FILE=cred.txt SMOKE_CASES='[["jira_list_projects",{}]]' node dist/smoke.js
```
เพิ่ม tool ใหม่: เพิ่ม object ใน `TOOLS` (`src/core/tools.ts`) แล้ว `npm run build` (manifest จะถูกสร้างใหม่ให้เอง)

## License
MIT โปรเจกต์นี้ไม่ได้เกี่ยวข้องหรือได้รับการรับรองจาก Atlassian หรือ GitHub
