const {
  normalizeFolderName,
  moveDocumentFiles,
  documentsPath,
  isWithin,
} = require("../utils/files");
const { reqBody } = require("../utils/http");
const {
  flexPermissionValid,
  PERMISSIONS,
} = require("../utils/middleware/multiUserProtected");
const { validatedRequest } = require("../utils/middleware/validatedRequest");
const fs = require("fs");
const path = require("path");

function documentEndpoints(app) {
  if (!app) return;
  app.post(
    "/document/create-folder",
    [validatedRequest, flexPermissionValid(PERMISSIONS.documentsManage)],
    async (request, response) => {
      try {
        const { name } = reqBody(request);
        let folder;
        try {
          folder = normalizeFolderName(name);
        } catch (e) {
          response.status(400).json({ success: false, message: e.message });
          return;
        }

        const storagePath = path.join(documentsPath, folder);
        if (!isWithin(path.resolve(documentsPath), path.resolve(storagePath)))
          throw new Error("Invalid folder name.");

        if (fs.existsSync(storagePath)) {
          response.status(500).json({
            success: false,
            message: "Folder by that name already exists",
          });
          return;
        }

        fs.mkdirSync(storagePath, { recursive: true });
        response.status(200).json({ success: true, message: null });
      } catch (e) {
        console.error(e);
        response.status(500).json({
          success: false,
          message: `Failed to create folder: ${e.message} `,
        });
      }
    }
  );

  app.post(
    "/document/move-files",
    [validatedRequest, flexPermissionValid(PERMISSIONS.documentsManage)],
    async (request, response) => {
      try {
        let body;
        try {
          body = reqBody(request);
        } catch {
          response
            .status(400)
            .json({ success: false, message: "Invalid JSON request body." });
          return;
        }
        const { files } = body || {};
        const { status, success, message } = await moveDocumentFiles(files);
        response.status(status).json({ success, message });
      } catch (e) {
        console.error(e);
        response
          .status(500)
          .json({ success: false, message: "Failed to move files." });
      }
    }
  );
}

module.exports = { documentEndpoints };
