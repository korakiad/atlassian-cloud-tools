# Atlassian Cloud Tools for Copilot

VS Code extension ที่เพิ่ม tool ให้ GitHub Copilot (agent mode) ใช้งาน **Jira Cloud** และ **Confluence Cloud** ได้
รองรับข้อมูลที่ย้ายมาจาก Data Center (DC) แล้ว

## ติดตั้ง
1. `Extensions` → `...` → **Install from VSIX…** → เลือกไฟล์ `atlassian-cloud-tools-<version>.vsix`
2. สร้าง API token ที่ https://id.atlassian.com/manage-profile/security/api-tokens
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
| confluence_get_page | อ่านหน้า/blog จาก id หรือ URL (page, blog, tiny link `/wiki/x/…`): `outline` (สารบัญ+ขนาด), `section` (เฉพาะส่วน), `format` markdown/storage | `GET /wiki/api/v2/pages/{id}?body-format=storage` (ไม่พบ → `/blogposts/{id}`) + render ผ่าน `contentbody/convert/async/view?contentIdContext={id}` |
| confluence_list_children | ลูกโดยตรงทุกชนิด (page, folder, whiteboard, database, embed) แบ่งหน้าด้วย `cursor` | `GET /wiki/api/v2/pages/{id}/direct-children` (ไม่พบ → `/folders/{id}/direct-children`) |
| confluence_list_spaces | รายชื่อ space | `GET /wiki/api/v2/spaces` |
| confluence_edit_page ✎ | **แก้บางส่วน** (replace_text / replace·insert·append·delete section / append / prepend) + `dryRun` + `expectedVersion` | GET storage → splice → validate → `PUT /wiki/api/v2/pages/{id}` |
| confluence_copy_page ✎ | **clone** ฝั่ง server (ไม่ผ่าน model): ทั้งหน้า / เฉพาะบาง section (`keepSections`) / clone แล้วแก้ (`operations`) / ทั้ง tree (`includeChildren`) — attachment, label ตามไปด้วย; `dryRun` ได้ | `POST /wiki/rest/api/content/{id}/copy` (body override), `…/pagehierarchy/copy` + `longtask` |
| confluence_create_page ✎ | สร้างหน้า (markdown หรือ storage) | `POST /wiki/api/v2/pages` |
| confluence_update_page ✎ | เขียนทับทั้งหน้า (ใช้เมื่อจะ rewrite ทั้งหมดเท่านั้น) | `PUT /wiki/api/v2/pages/{id}` |
| confluence_add_comment ✎ | comment ท้ายหน้าหรือ blog post | `POST /wiki/api/v2/footer-comments` (`pageId` / `blogPostId`) |
| atlassian_resolve_link | แปลงลิงก์ DC/Cloud → object บน Cloud | Jira key / CQL by title |

✎ = เขียนข้อมูล (มีหน้าจอยืนยัน)

## หน้า Confluence ขนาดใหญ่ (สำหรับ agent)
- อ่าน: `outline=true` ก่อน → อ่านเฉพาะ `section="s3"` (ไม่ต้องโหลดทั้งหน้าเข้า context)
- หน้าใหญ่มาก (ทดสอบแล้วถึง ~1 MB / 1,300 heading / 3,000 macro): outline เลือกระดับ heading ให้อัตโนมัติ, เจาะลึกด้วย `outlineUnder`, กรองด้วย `headingContains`, แบ่งหน้าด้วย `outlineOffset`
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
# smoke test กับ site จริง (อ่านอย่างเดียว เว้นแต่ SMOKE_WRITE=1)
ATL_SITE=https://x.atlassian.net ATL_CRED_FILE=cred.txt SMOKE_CASES='[["jira_list_projects",{}]]' node dist/smoke.js
```
เพิ่ม tool ใหม่: เพิ่ม object ใน `TOOLS` (`src/core/tools.ts`) แล้ว `npm run build` (manifest จะถูกสร้างใหม่ให้เอง)
