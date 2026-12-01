# Atlassian Cloud Tools for Copilot

ส่วนขยายของ VS Code ที่ให้ GitHub Copilot (agent mode) ใช้งาน **Jira Cloud** และ **Confluence Cloud** ได้
เครื่องมือชุดนี้เขียนขึ้นใหม่ตามเครื่องมือของ MCP server ที่ Atlassian ทำเอง (Rovo MCP v2) โดยเรียกผ่าน REST API สาธารณะด้วย API token ของคุณ
ใช้ชื่อเครื่องมือเดียวกัน พารามิเตอร์เดียวกัน และรูปแบบ HTML ของเนื้อหาแบบเดียวกัน

English: [README.md](README.md)

## ติดตั้ง
1. `Extensions` → `...` → **Install from VSIX…** → เลือก `atlassian-cloud-tools-<version>.vsix`
2. สร้าง API token ที่ https://id.atlassian.com/manage-profile/security/api-tokens
   (token แบบ classic ไม่ใช่แบบ "with scopes")
3. `Ctrl+Shift+P` → **Atlassian Tools: Set API Token** → ใส่ site (`https://<company>.atlassian.net`) อีเมล และ token
   token เก็บใน SecretStorage ของ VS Code ไม่ได้อยู่ใน settings.json
4. (ไม่บังคับ) ตั้ง `atlassianTools.legacyDcUrls` เป็น URL ของ Data Center เดิม เช่น `["https://jira.company.local", "https://wiki.company.local"]`

ใน Copilot Chat (Agent mode) อ้างถึงเครื่องมือได้ด้วย `#` เช่น `#getJiraIssue ABC-123`, `#searchConfluence`
เครื่องมือที่ **เขียนข้อมูล** จะถามยืนยันก่อนทุกครั้ง

ต้องใช้ VS Code 1.100 ขึ้นไป

## เนื้อหาถูกจัดการอย่างไร
Confluence และ Jira เก็บเนื้อหาเป็นโครงสร้างเอกสารแบบต้นไม้ (ADF) เครื่องมืออ่านและเขียนโครงสร้างนี้โดยตรง ส่วน HTML กับ markdown ใช้เฉพาะตอนรับส่งกับ agent

- **อ่าน:** แสดงโครงสร้างเป็น HTML โดยทุกชิ้นมี `data-local-id` วันที่ สถานะ การ mention emoji สถานะของ task และ decision, panel, layout, macro และไฟล์แนบอยู่ครบ
- **แก้:** คำสั่งแก้ระบุชิ้นด้วย id (`replaceNode`, `insertNodeAfter`, `deleteNode` ฯลฯ) เฉพาะชิ้นนั้นที่ถูกเปลี่ยน ชิ้นอื่นทั้งหมดถูกส่งกลับไปยัง Confluence ตามที่อ่านมาโดยไม่ผ่านการแปลงเป็น HTML
- **ไม่ตัดเนื้อหาทิ้งเงียบๆ:** ชนิดเนื้อหา รูปแบบตัวอักษร หรือ attribute ที่ตัวแปลงไม่มีรูปแบบ HTML ให้ จะถูกพาไปเป็น JSON ดิบและกลับมาเหมือนเดิม ทุกครั้งที่อ่าน แต่ละชิ้นระดับบนสุดจะถูกแปลงกลับแล้วเทียบกับต้นฉบับ ชิ้นที่แปลงกลับไม่ตรงจะถูกส่งเป็น JSON ดิบทั้งชิ้นและแจ้งไว้ใน `unconvertedNodes`
- **การเขียนเข้มงวด:** HTML ที่ตัวอ่านไม่รู้จัก (tag, attribute หรือค่า) จะถูกปฏิเสธพร้อมบอกว่าเป็นตัวไหน และไม่มีอะไรถูกบันทึก Confluence และ Jira ปฏิเสธชนิดเนื้อหาที่ไม่รู้จักตอนบันทึก แต่ attribute หรือรูปแบบตัวอักษรที่ไม่รู้จักจะถูกทิ้งโดยไม่แจ้ง เครื่องมือจึงเขียนเฉพาะ attribute และรูปแบบที่อยู่ในตารางของตัวเอง และ `setAttrs` ปฏิเสธชื่อ attribute ที่ชิ้นนั้นไม่มี
- **markdown ใช้กับข้อความธรรมดา:** การอ่านเป็น markdown จะบอกว่าอะไรที่ markdown เก็บไม่ได้ (`lostFeatures`) และการเขียนทับทั้งหน้าด้วย markdown จะถูกปฏิเสธถ้าหน้านั้นมีเนื้อหาที่ markdown เก็บไม่ได้

ไม่มีกฎเกี่ยวกับสิ่งที่อยู่ในหน้า (ไม่มี section ไม่มี pattern ของ macro หรือ comment) กฎที่มีเป็นกฎของการทำงาน คือ snapshot token, draft และสิ่งที่เขียนได้

## เครื่องมือ
ลงทะเบียน 17 เครื่องมือ ✎ = เขียนข้อมูล (แสดงหน้าต่างยืนยัน)

| เครื่องมือ | ทำอะไร | Endpoint |
|---|---|---|
| getConfluenceContent | อ่านหน้า live doc หรือ blog post ด้วย id หรือ URL `detail`: `summary` (ค่าเริ่มต้น: ชื่อ ข้อความตอนต้น จำนวนคำ), `outline` (หัวข้อพร้อม id), `full` (เนื้อหาทั้งหมด) `content_format`: `html` (ค่าเริ่มต้น) หรือ `markdown` `draft` อ่าน draft อ่าน comment ด้วย id ได้ ส่วน folder, whiteboard, database, embed อ่านได้แค่ชื่อและตำแหน่ง | `GET /wiki/api/v2/pages/{id}?body-format=atlas_doc_format` (ไม่พบ → `/blogposts/{id}`) |
| createConfluenceContent ✎ | สร้างหน้า live doc หรือ blog post (เนื้อหาเป็น HTML หรือ markdown) สร้าง folder / whiteboard / database เปล่า หรือ embed หน้าและ blog post จะเป็น **draft** ยกเว้นส่ง `draft=false` | `POST /wiki/api/v2/pages`, `/blogposts`, `/folders`, `/whiteboards`, `/databases`, `/embeds` |
| updateConfluenceContent ✎ | แก้ทีละชิ้นด้วย id (`edits`) เขียนทับทั้งหน้า (`body`) เปลี่ยนชื่อ (`title`) ต้องส่ง `snapshotToken` จากการอ่าน `dryRun` ให้ Confluence ตรวจแล้วคืน HTML ผลลัพธ์โดยไม่บันทึก `draft` บันทึกลง draft | `PUT /wiki/api/v2/pages/{id}` (`atlas_doc_format`); dry run: `contentbody/convert/async/storage` |
| searchConfluence | ค้นหาด้วย CQL | `GET /wiki/rest/api/search` |
| getJiraIssue | อ่าน issue (description เป็น HTML โดยค่าเริ่มต้น) ขอ field เพิ่มด้วยชื่อได้ | `GET /rest/api/3/issue/{key}` |
| searchJiraIssuesUsingJql | ค้นหาด้วย JQL | `POST /rest/api/3/search/jql` |
| createJiraIssue ✎ | สร้าง issue (description เป็น HTML หรือ markdown, field อื่นระบุด้วยชื่อ) | `POST /rest/api/3/issue` |
| editJiraIssue ✎ | ตั้งค่า field ของ issue | `PUT /rest/api/3/issue/{key}` |
| transitionJiraIssue ✎ | เปลี่ยนสถานะตาม workflow | `POST /rest/api/3/issue/{key}/transitions` |
| addOrEditJiraIssueComment ✎ | เพิ่ม comment หรือเขียนทับ comment เดิม | `POST` / `PUT /rest/api/3/issue/{key}/comment` |
| listJiraIssueComments | อ่าน comment ของ issue | `GET /rest/api/3/issue/{key}/comment` |
| atlassianUserInfo | accountId ของผู้ใช้ปัจจุบัน | `GET /rest/api/3/myself` |
| getAccessibleAtlassianResources | site ที่ตั้งค่าไว้ | `GET /_edge/tenant_info` |
| discover | หา operation ใน catalog จากสิ่งที่ต้องการทำ | (ไม่เรียก API) |
| executeRead | รัน operation ประเภทอ่าน | ดูด้านล่าง |
| executeWrite ✎ | รัน operation ประเภทเขียน | ดูด้านล่าง |
| executeDestructive ✎ | รัน operation ที่ลบหรือย้อนบางอย่าง | ดูด้านล่าง |

### Operation (ผ่าน `discover` → `execute…`)
| Operation | ทำอะไร |
|---|---|
| getContentFormatGuide | คู่มือรูปแบบ HTML และการแก้ด้วย id ของชิ้น agent อ่านหนึ่งครั้งก่อนเขียน |
| listConfluenceComments, getConfluenceComment | footer comment และ inline comment พร้อม reply (HTML โดยค่าเริ่มต้น) |
| createConfluenceComment ✎, updateConfluenceComment ✎, updateConfluenceCommentResolution ✎ | comment, reply, inline comment บนข้อความ; เขียนทับ comment; resolve / reopen |
| getConfluenceContentAncestors, getConfluenceContentDescendants, listConfluenceContent | เส้นทางไปยังหน้า สิ่งที่อยู่ใต้หน้าหรือ folder เนื้อหาใน space (รวม draft ของคุณ) |
| listConfluenceSpaces, getConfluenceSpace | space |
| listConfluenceContentVersions, getConfluenceContentVersion, restoreConfluenceContentVersion ✎ | ประวัติ version, อ่าน version เก่า, ย้อนกลับ (เป็น version ใหม่) |
| moveConfluenceContent ✎, copyConfluenceContent ✎ | ย้ายหน้า; copy หน้าบน server (ไฟล์แนบและ label ตามไปด้วย) |
| addLabelsToConfluenceContent ✎, removeLabelFromConfluenceContent ✎ | label |
| listConfluenceAttachments, createConfluenceAttachment ✎ | ดูไฟล์แนบ; upload ไฟล์ในเครื่อง (ผลลัพธ์มี `fileId` และ `collection` สำหรับใส่รูปในหน้า) |
| listConfluenceTasks, completeConfluenceTask ✎, reopenConfluenceTask ✎ | inline task |
| listJiraIssueTransitions, lookupJiraAccountId, listJiraIssueAssignableUsers, listJiraProjects, listJiraProjectIssueTypesMetadata, getJiraIssueTypeMetaWithFields, getJiraCurrentUser | ข้อมูลประกอบของ Jira |
| listJiraFields, resolveLegacyLink | ไม่มีในชุดของ Atlassian: หา id ของ custom field จากชื่อ; แปลงลิงก์ Data Center เดิมเป็นของบน Cloud |

## การแก้หน้า
1. `getConfluenceContent` ด้วย `detail=full` คืน HTML และ `snapshotToken` (`v:<version>`)
2. `updateConfluenceContent` พร้อม token นั้นและ `edits` เช่น
   `[{ "name": "replaceNode", "localId": "a1b2c3d4e5f6", "value": "<p>ข้อความใหม่</p>" }]`
   ชื่อคำสั่ง: `replaceNode`, `insertNodeBefore`, `insertNodeAfter`, `appendNodeToEnd`, `deleteNode`, `removeNodes`, `moveNode`, `setAttrs`
3. ถ้าหน้าถูกเปลี่ยนหลังจากอ่าน คำตอบคือ `snapshot_stale` และไม่มีอะไรถูกบันทึก agent ต้องอ่านใหม่แล้วทำการแก้ใหม่
   ถ้า id ไม่ตรงกับชิ้นใด คำตอบคือ `granular_edit_unresolved` และไม่มีอะไรถูกบันทึก
4. คำตอบมี token ถัดไป id คงเดิมข้าม version: Confluence เก็บ id ที่ส่งให้ ส่วนชิ้นที่ยังไม่มี id จะได้ id ที่คำนวณจากเนื้อหาของชิ้นนั้นเอง

## Draft
- `createConfluenceContent` สร้างหน้าหรือ blog post เป็น **draft ที่ยังไม่ publish** และคืน `editUrl` ให้คุณตรวจและ publish ใน Confluence ส่ง `draft=false` เพื่อ publish ทันที live doc ไม่มีขั้น draft
- เนื้อหาที่ไม่เคย publish จะยังเป็น draft เมื่อถูกแก้ ส่ง `draft=false` ตอนแก้เพื่อ publish
- `getConfluenceContent draft=true` อ่าน draft ของหน้าที่ publish แล้ว (สิ่งที่พิมพ์ใน editor แต่ยังไม่ publish) การแก้ด้วย token นั้นพร้อม `draft=true` จะบันทึก draft ส่วนการ publish draft ของเนื้อหาที่ publish ไปแล้ว เครื่องมือไม่ทำ คุณเป็นคน publish ใน Confluence
- token ของ version ที่ publish เริ่ม draft ได้เฉพาะเมื่อ Confluence ยังไม่มี draft การบันทึก draft จึงไม่ลบข้อความที่มีคนพิมพ์ค้างไว้

## สิ่งที่คุณทำเอง
- **การ publish draft** เว้นแต่คุณสั่งให้ agent ทำ (`draft=false`)
- **การลบและ archive** ไม่มีเครื่องมือสำหรับสองอย่างนี้ ให้ทำใน Confluence
- เครื่องมือ ✎ อื่นทั้งหมดมีผลทันทีเมื่อคุณกดยืนยัน

## ข้อจำกัด
ข้อจำกัดเหล่านี้มาจาก Confluence, REST หรือจากการทำตามแบบของ Atlassian และไม่ได้ถูกแก้อ้อม

- `detail=summary` เป็นค่าเริ่มต้นของ `getConfluenceContent` และคืนเฉพาะข้อความตอนต้น ถ้าจะตอบคำถามเกี่ยวกับหน้า agent ต้องขอ `detail=full`
- draft ไม่มีเลข version การบันทึก draft จึงเป็นแบบ "ตรวจแล้วค่อยเขียน" ถ้าบันทึกสองครั้งในจังหวะเดียวกันจะแยกไม่ได้
- draft ที่ค้างอยู่ไม่ได้ตามหน้าที่ publish เสมอ ในการทดสอบครั้งหนึ่ง การแก้หน้าที่ publish ไปถึง draft หลังผ่านไปราวห้าวินาที แต่ในการทดสอบก่อนหน้าไม่ไปถึงเลย เครื่องมือจึงไม่ publish draft ของเนื้อหาที่ publish ไปแล้ว เพราะอาจทำให้การแก้ที่ publish แล้วหายไปโดยไม่มีใครรู้
- การแก้หน้าที่ publish อาจไม่ไปถึง editor ของ Confluence ที่มีคนเปิดหน้านั้นค้างไว้ ถ้าคนนั้นกด publish version ของเขาจะทับ (มีรายงานแบบเดียวกันกับ server ของ Atlassian เอง ส่วนที่นี่ยังไม่ได้ทดสอบด้วยผู้ใช้สองคน)
- Confluence เขียนบางอย่างใหม่ทุกครั้งที่บันทึก (ลำดับของรูปแบบตัวอักษร พารามิเตอร์ภายในของ macro และ metadata ของลิงก์) สิ่งเหล่านี้ไม่ใช่เนื้อหา แต่สอง version จะไม่ตรงกันทุก byte
- Confluence ไม่เก็บ id ของเนื้อหาบางชนิด (กรอบรูปภาพ ตารางซ้อนของหน้าเก่า) ชิ้นแบบนี้ได้ id จากเนื้อหาของมันทุกครั้งที่อ่าน id จึงเปลี่ยนเมื่อชิ้นนั้นถูกแก้
- ไม่มีเครื่องมืออ่านบางส่วนของหน้า การอ่านมีแบบสรุป สารบัญ หรือทั้งหน้า หน้าที่ใหญ่มากจะได้ผลลัพธ์ใหญ่ Copilot จะบันทึกเป็นไฟล์แล้วอ่านเป็นช่วง (HTML มีหนึ่ง block ต่อบรรทัด)
- whiteboard และ database สร้างได้แบบเปล่าและอ่านเนื้อหาไม่ได้ เครื่องมือ Rovo search, Teamwork Graph และ Loom ของ server ของ Atlassian ไม่มี REST API สาธารณะ จึงไม่มีในชุดนี้
- Jira รับชนิดเนื้อหาน้อยกว่า Confluence (ไม่มี layout และ macro ของ Confluence) สิ่งที่ Jira ปฏิเสธจะกลับมาเป็นข้อความ error ของ Jira
- description หรือ comment ของ Jira ถูกเขียนทับทั้งก้อน ถ้าจะแก้บางส่วน agent ต้องอ่านเป็น HTML แก้ แล้วส่งกลับทั้งหมด

## พัฒนา
```bash
npm install
npm run build        # bundle และสร้าง contributes.languageModelTools ใน package.json ใหม่จาก src/core/tools.ts
npm test             # เทสต์ของตัวแปลงและของเครื่องมือ (ไม่ต่อเครือข่าย)
npm run typecheck
npm run package      # → atlassian-cloud-tools-<version>.vsix

# เทสต์กับ site จริง: สร้างเนื้อหาทดสอบใต้ E2E_PARENT และทิ้งไว้
ATL_SITE=https://<site>.atlassian.net ATL_CRED_FILE=<ไฟล์ที่มีบรรทัดเดียว email:token> E2E_PARENT=<page id> npm run e2e
```

โครงสร้าง: `src/core/adf/` (โครงสร้างเอกสาร ↔ HTML, id, คำสั่งแก้, markdown), `src/core/confluence.ts`, `src/core/jira.ts`, `src/core/catalog.ts` (discover / execute), `src/core/guide.ts` (คู่มือรูปแบบ), `src/extension.ts` (ลงทะเบียนกับ VS Code)

เทสต์ที่สำคัญที่สุดอยู่ใน `test/adf.test.ts`: เอกสารที่แปลงเป็น HTML แล้วแปลงกลับต้องเป็นเอกสารเดิม ทั้งหน้าที่บันทึกมาจาก site จริง และเนื้อหาที่มีชนิด รูปแบบ และ attribute ที่โค้ดไม่รู้จัก

## License
MIT
