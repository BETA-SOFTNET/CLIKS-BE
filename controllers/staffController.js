const db = require('../db/connection');
const { sendSuccess, sendError } = require('../utils/response');

// Ensure extra helper columns exist on the employees table
const initColumns = async () => {
    const columns = [
        'department',
        'designation',
        'emergency_contact',
        'bank_details',
        'address',
        'shift',
        'notes',
        'salary_structure',
        'roles',
        'permissions',
        'profile_photo',
        'documents',
        'salary_type',
        'performance_rating',
        'target_score',
        'leave_balance',
        'deduct_tds',
        'monthly_leave_quota',
        'annual_bonus',
        'annual_bonus_pct',
        'weekly_off',
        'esi_number',
        'employee_code',
        'city',
        'state',
        'pincode',
        'pan_number',
        'pf_number'
    ];
    for (const col of columns) {
        try {
            await db.prepare(`ALTER TABLE employees ADD COLUMN ${col} TEXT`).run();
        } catch (e) {
            // Column already exists, ignore
        }
    }
};
initColumns();

const staffController = {
    // 1. POST /staff
    createStaff: async (req, res) => {
        const { name, role, email, phone, salary, status, hire_date, department, designation, address, emergency_contact, bank_details, shift, deduct_tds, monthly_leave_quota, annual_bonus, weekly_off, esi_number, employee_code, pan_number, pf_number, performance_rating, target_score } = req.body;
        if (!name) return sendError(res, 'Name is required', 400);

        try {
            // Prevent duplicate employee code for the same organization
            if (employee_code && String(employee_code).trim()) {
                const cleanCode = String(employee_code).trim();
                const existingCode = await db.prepare('SELECT * FROM employees WHERE user_id = ? AND LOWER(TRIM(employee_code)) = LOWER(?)').get(req.user.id, cleanCode);
                if (existingCode) {
                    return sendSuccess(res, existingCode, 'Staff already onboarded', 200);
                }
            }

            // Anti-duplicate protection: prevent duplicate record on rapid consecutive clicks
            const trimmedName = String(name).trim();
            const cleanPhone = phone ? String(phone).trim() : null;
            const cleanEmail = email ? String(email).trim() : null;
            if (trimmedName && (cleanPhone || cleanEmail)) {
                let dupCheckQuery = 'SELECT * FROM employees WHERE user_id = ? AND LOWER(TRIM(name)) = LOWER(?)';
                const dupCheckParams = [req.user.id, trimmedName];
                if (cleanPhone && cleanEmail) {
                    dupCheckQuery += ' AND (phone = ? OR LOWER(email) = LOWER(?))';
                    dupCheckParams.push(cleanPhone, cleanEmail);
                } else if (cleanPhone) {
                    dupCheckQuery += ' AND phone = ?';
                    dupCheckParams.push(cleanPhone);
                } else if (cleanEmail) {
                    dupCheckQuery += ' AND LOWER(email) = LOWER(?)';
                    dupCheckParams.push(cleanEmail);
                }
                dupCheckQuery += ' ORDER BY id DESC LIMIT 1';

                const existingStaff = await db.prepare(dupCheckQuery).get(...dupCheckParams);
                if (existingStaff) {
                    return sendSuccess(res, existingStaff, 'Staff already onboarded', 200);
                }
            }

            if (esi_number && String(esi_number).trim()) {
                const cleanEsi = String(esi_number).trim();
                const existingWithEsi = await db.prepare(`
                    SELECT id, name FROM employees 
                    WHERE user_id = ? AND (LOWER(esi_number) = LOWER(?) OR LOWER(address) LIKE ?)
                `).get(req.user.id, cleanEsi, `%"esi_number":"${cleanEsi.toLowerCase()}"%`);
                if (existingWithEsi) {
                    return sendError(res, `ESI Number "${cleanEsi}" is already assigned to ${existingWithEsi.name}. ESI Number must be unique.`, 400);
                }
            }

            const now = new Date().toISOString();
            const cols = ['user_id', 'name', 'role', 'email', 'phone', 'salary', 'status', 'hire_date', 'department', 'designation', 'address', 'emergency_contact', 'bank_details', 'shift', 'deduct_tds', 'monthly_leave_quota', 'annual_bonus', 'weekly_off', 'esi_number', 'employee_code', 'created_at', 'updated_at'];
            const vals = [
                req.user.id,
                name,
                role || 'Staff',
                email || null,
                phone || null,
                salary || 0,
                status || 'active',
                hire_date || now.split('T')[0],
                department || 'Operations',
                designation || 'Associate',
                address ? (typeof address === 'object' ? JSON.stringify(address) : address) : null,
                emergency_contact ? (typeof emergency_contact === 'object' ? JSON.stringify(emergency_contact) : emergency_contact) : null,
                bank_details ? (typeof bank_details === 'object' ? JSON.stringify(bank_details) : bank_details) : null,
                shift ? (typeof shift === 'object' ? JSON.stringify(shift) : shift) : null,
                deduct_tds !== undefined ? (deduct_tds ? 1 : 0) : 0,
                monthly_leave_quota !== undefined ? monthly_leave_quota : 1.5,
                annual_bonus !== undefined ? annual_bonus : null,
                weekly_off || 'Sunday Off',
                esi_number || null,
                employee_code || null,
                now,
                now
            ];

            try {
                const pragmaCols = await db.prepare('PRAGMA table_info(employees)').all();
                const pragmaColNames = (Array.isArray(pragmaCols) ? pragmaCols : []).map(c => c.name);
                if (pragmaColNames.includes('pan_number') && pan_number !== undefined) {
                    cols.push('pan_number');
                    vals.push(pan_number);
                }
                if (pragmaColNames.includes('pf_number') && pf_number !== undefined) {
                    cols.push('pf_number');
                    vals.push(pf_number);
                }
                if (pragmaColNames.includes('performance_rating') && performance_rating !== undefined && performance_rating !== null && performance_rating !== '') {
                    cols.push('performance_rating');
                    vals.push(performance_rating);
                }
                if (pragmaColNames.includes('target_score') && target_score !== undefined && target_score !== null && target_score !== '') {
                    cols.push('target_score');
                    vals.push(target_score);
                }
            } catch (pragmaErr) {}

            const placeholders = cols.map(() => '?').join(', ');
            const result = await db.prepare(`INSERT INTO employees (${cols.join(', ')}) VALUES (${placeholders})`).run(...vals);

            const newStaff = await db.prepare('SELECT * FROM employees WHERE id = ?').get(result.lastInsertRowid);
            return sendSuccess(res, newStaff, 'Staff added successfully', 201);
        } catch (error) {
            console.error('[Staff Controller] Error creating staff:', error);
            return sendError(res, 'Failed to create staff', 500);
        }
    },

    // 2. GET /staff (with filtering by status, department, designation)
    getStaff: async (req, res) => {
        const { status, department, designation } = req.query;
        try {
            let query = 'SELECT * FROM employees WHERE user_id = ?';
            const params = [req.user.id];

            if (status) {
                query += ' AND status = ?';
                params.push(status);
            }
            if (department) {
                query += ' AND department = ?';
                params.push(department);
            }
            if (designation) {
                query += ' AND designation = ?';
                params.push(designation);
            }

            query += ' ORDER BY id DESC';
            const staff = await db.prepare(query).all(...params);
            return sendSuccess(res, staff, 'Staff retrieved successfully');
        } catch (error) {
            console.error('[Staff Controller] Error fetching staff:', error);
            return sendError(res, 'Failed to fetch staff', 500);
        }
    },

    // GET /staff/search
    searchStaff: async (req, res) => {
        const { q } = req.query;
        try {
            let sql = "SELECT * FROM employees WHERE user_id = ? AND status = 'active'";
            const params = [req.user.id];
            
            if (q && q.trim()) {
                const searchVal = `%${q.trim()}%`;
                sql += " AND (name LIKE ? OR department LIKE ? OR designation LIKE ? OR ('CLK-00' || id) LIKE ? OR CAST(id AS TEXT) LIKE ?)";
                params.push(searchVal, searchVal, searchVal, searchVal, searchVal);
            }
            
            const staff = await db.prepare(sql).all(...params);
            return sendSuccess(res, staff, 'Staff search completed successfully');
        } catch (error) {
            console.error('[Staff Controller] Search error:', error);
            return sendError(res, 'Failed to search staff', 500);
        }
    },

    // 3. GET /staff/:id
    getStaffById: async (req, res) => {
        const { id } = req.params;
        try {
            const staff = await db.prepare('SELECT * FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!staff) return sendError(res, 'Staff member not found', 404);
            return sendSuccess(res, staff, 'Staff member retrieved successfully');
        } catch (error) {
            console.error('[Staff Controller] Error getting staff:', error);
            return sendError(res, 'Failed to get staff member', 500);
        }
    },

    // 4. PUT /staff/:id
    updateStaff: async (req, res) => {
        const { id } = req.params;
        const fields = req.body;
        try {
            const numericId = parseInt(id, 10);
            const existing = await db.prepare(`
                SELECT * FROM employees 
                WHERE (id = ? ${!isNaN(numericId) ? 'OR id = ?' : ''} OR employee_code = ?) AND user_id = ?
            `).get(...(!isNaN(numericId) ? [id, numericId, String(id), req.user.id] : [id, String(id), req.user.id]));

            if (!existing) return sendError(res, 'Staff member not found', 404);
            const targetId = existing.id;

            if (fields.esi_number && String(fields.esi_number).trim()) {
                const cleanEsi = String(fields.esi_number).trim();
                const existingWithEsi = await db.prepare(`
                    SELECT id, name FROM employees 
                    WHERE user_id = ? AND id != ? AND (LOWER(esi_number) = LOWER(?) OR LOWER(address) LIKE ?)
                `).get(req.user.id, id, cleanEsi, `%"esi_number":"${cleanEsi.toLowerCase()}"%`);
                if (existingWithEsi) {
                    return sendError(res, `ESI Number "${cleanEsi}" is already assigned to ${existingWithEsi.name}. ESI Number must be unique.`, 400);
                }
            }

            const ALLOWED_STAFF_COLS = [
                'name', 'role', 'email', 'phone', 'salary', 'status', 'hire_date',
                'department', 'designation', 'emergency_contact', 'bank_details',
                'address', 'shift', 'notes', 'salary_structure', 'roles', 'permissions',
                'profile_photo', 'documents', 'salary_type', 'performance_rating',
                'target_score', 'leave_balance', 'deduct_tds', 'monthly_leave_quota',
                'annual_bonus', 'annual_bonus_pct', 'weekly_off', 'esi_number', 'employee_code',
                'city', 'state', 'pincode', 'pan_number', 'pf_number'
            ];

            let tableCols = ALLOWED_STAFF_COLS;
            try {
                const pgCols = await db.prepare("SELECT column_name FROM information_schema.columns WHERE table_name = 'employees'").all();
                if (Array.isArray(pgCols) && pgCols.length > 0) {
                    tableCols = pgCols.map(c => c.column_name);
                } else {
                    const pragmaCols = await db.prepare('PRAGMA table_info(employees)').all();
                    if (Array.isArray(pragmaCols) && pragmaCols.length > 0) {
                        tableCols = pragmaCols.map(c => c.name);
                    }
                }
            } catch (pragmaErr) {
                console.warn('[Staff Controller] column lookup fallback to allowed columns');
            }

            const NULLABLE_TYPED_COLS = new Set([
                'dob', 'joining_date', 'basic_salary', 'performance_rating',
                'leave_balance', 'monthly_leave_quota', 'annual_bonus',
                'annual_bonus_pct', 'target_score'
            ]);

            const updates = [];
            const params = [];
            for (const [key, value] of Object.entries(fields)) {
                if (key !== 'id' && key !== 'user_id' && tableCols.includes(key)) {
                    updates.push(`${key} = ?`);
                    const normalizedVal = (value === '' && NULLABLE_TYPED_COLS.has(key))
                        ? null
                        : (typeof value === 'object' && value !== null ? JSON.stringify(value) : value);
                    params.push(normalizedVal);
                }
            }

            if (updates.length > 0) {
                updates.push('updated_at = ?');
                params.push(new Date().toISOString());
                params.push(targetId, req.user.id);

                await db.prepare(`UPDATE employees SET ${updates.join(', ')} WHERE id = ? AND user_id = ?`).run(...params);
            }

            const updated = await db.prepare('SELECT * FROM employees WHERE id = ?').get(targetId);
            return sendSuccess(res, updated, 'Staff member updated successfully');
        } catch (error) {
            console.error('[Staff Controller] Error updating staff:', error);
            return sendError(res, 'Failed to update staff member', 500);
        }
    },

    // 5. DELETE /staff/:id
    deleteStaff: async (req, res) => {
        const { id } = req.params;
        try {
            const result = await db.prepare('DELETE FROM employees WHERE id = ? AND user_id = ?').run(id, req.user.id);
            if (result.changes === 0) return sendError(res, 'Staff member not found', 404);
            return sendSuccess(res, null, 'Staff member deleted successfully');
        } catch (error) {
            console.error('[Staff Controller] Error deleting staff:', error);
            return sendError(res, 'Failed to delete staff member', 500);
        }
    },

    // 6. GET /staff/search?q=arun
    searchStaff: async (req, res) => {
        const { q } = req.query;
        try {
            const searchTerm = `%${q || ''}%`;
            const staff = await db.prepare(`
                SELECT * FROM employees 
                WHERE user_id = ? AND (name LIKE ? OR email LIKE ? OR department LIKE ?)
            `).all(req.user.id, searchTerm, searchTerm, searchTerm);
            return sendSuccess(res, staff, 'Search completed successfully');
        } catch (error) {
            console.error('[Staff Controller] Error searching staff:', error);
            return sendError(res, 'Search failed', 500);
        }
    },

    // 10. POST /staff/:id/profile-photo
    uploadProfilePhoto: async (req, res) => {
        const { id } = req.params;
        const { photo_url } = req.body;
        try {
            await db.prepare('UPDATE employees SET profile_photo = ? WHERE id = ? AND user_id = ?').run(photo_url || null, id, req.user.id);
            return sendSuccess(res, { photo_url }, 'Profile photo updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to update profile photo', 500);
        }
    },

    // 11. GET /staff/:id/profile
    getProfile: async (req, res) => {
        const { id } = req.params;
        try {
            const staff = await db.prepare('SELECT * FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!staff) return sendError(res, 'Staff member not found', 404);
            return sendSuccess(res, staff, 'Profile retrieved successfully');
        } catch (error) {
            return sendError(res, 'Failed to retrieve profile', 500);
        }
    },

    // 12. POST /staff/:id/documents
    uploadDocuments: async (req, res) => {
        const { id } = req.params;
        const { document } = req.body;
        try {
            const staff = await db.prepare('SELECT documents FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!staff) return sendError(res, 'Staff member not found', 404);

            const docs = JSON.parse(staff.documents || '[]');
            const newDoc = { id: Date.now().toString(), name: document.name, url: document.url, uploaded_at: new Date().toISOString() };
            docs.push(newDoc);

            await db.prepare('UPDATE employees SET documents = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(docs), id, req.user.id);
            return sendSuccess(res, newDoc, 'Document uploaded successfully');
        } catch (error) {
            return sendError(res, 'Failed to upload document', 500);
        }
    },

    // 13. GET /staff/:id/documents
    getDocuments: async (req, res) => {
        const { id } = req.params;
        try {
            const staff = await db.prepare('SELECT documents FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!staff) return sendError(res, 'Staff member not found', 404);
            return sendSuccess(res, JSON.parse(staff.documents || '[]'), 'Documents retrieved successfully');
        } catch (error) {
            return sendError(res, 'Failed to retrieve documents', 500);
        }
    },

    // 14. DELETE /staff/:id/documents/:documentId
    deleteDocument: async (req, res) => {
        const { id, documentId } = req.params;
        try {
            const staff = await db.prepare('SELECT documents FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            if (!staff) return sendError(res, 'Staff member not found', 404);

            const docs = JSON.parse(staff.documents || '[]');
            const filtered = docs.filter(d => d.id !== documentId);

            await db.prepare('UPDATE employees SET documents = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(filtered), id, req.user.id);
            return sendSuccess(res, null, 'Document deleted successfully');
        } catch (error) {
            return sendError(res, 'Failed to delete document', 500);
        }
    },

    // 15-16. Address Endpoints
    setAddress: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare('UPDATE employees SET address = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(req.body), id, req.user.id);
            return sendSuccess(res, req.body, 'Address updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to update address', 500);
        }
    },

    // 17-18. Emergency Contact
    setEmergencyContact: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare('UPDATE employees SET emergency_contact = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(req.body), id, req.user.id);
            return sendSuccess(res, req.body, 'Emergency contact updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to update emergency contact', 500);
        }
    },
    getEmergencyContact: async (req, res) => {
        const { id } = req.params;
        try {
            const staff = await db.prepare('SELECT emergency_contact FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            return sendSuccess(res, JSON.parse(staff?.emergency_contact || '{}'), 'Emergency contact retrieved');
        } catch (error) {
            return sendError(res, 'Failed to retrieve emergency contact', 500);
        }
    },

    // 19-20. Bank Details
    setBankDetails: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare('UPDATE employees SET bank_details = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(req.body), id, req.user.id);
            return sendSuccess(res, req.body, 'Bank details updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to update bank details', 500);
        }
    },
    getBankDetails: async (req, res) => {
        const { id } = req.params;
        try {
            const staff = await db.prepare('SELECT bank_details FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            return sendSuccess(res, JSON.parse(staff?.bank_details || '{}'), 'Bank details retrieved');
        } catch (error) {
            return sendError(res, 'Failed to retrieve bank details', 500);
        }
    },

    // 21-22. Salary Structure
    setSalaryStructure: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare('UPDATE employees SET salary_structure = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(req.body), id, req.user.id);
            return sendSuccess(res, req.body, 'Salary structure updated successfully');
        } catch (error) {
            return sendError(res, 'Failed to update salary structure', 500);
        }
    },
    getSalaryStructure: async (req, res) => {
        const { id } = req.params;
        try {
            const staff = await db.prepare('SELECT salary_structure FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            return sendSuccess(res, JSON.parse(staff?.salary_structure || '{}'), 'Salary structure retrieved');
        } catch (error) {
            return sendError(res, 'Failed to retrieve salary structure', 500);
        }
    },

    // Departments and Designations list/updates
    setDepartment: async (req, res) => {
        const { id } = req.params;
        const { department } = req.body;
        try {
            await db.prepare('UPDATE employees SET department = ? WHERE id = ? AND user_id = ?').run(department, id, req.user.id);
            return sendSuccess(res, { department }, 'Department updated');
        } catch (error) {
            return sendError(res, 'Failed to update department', 500);
        }
    },
    getDepartments: async (req, res) => {
        try {
            const list = await db.prepare('SELECT DISTINCT department FROM employees WHERE user_id = ?').all(req.user.id);
            return sendSuccess(res, list.map(item => item.department || 'Operations'), 'Departments retrieved');
        } catch (error) {
            return sendError(res, 'Failed to retrieve departments', 500);
        }
    },
    setDesignation: async (req, res) => {
        const { id } = req.params;
        const { designation } = req.body;
        try {
            await db.prepare('UPDATE employees SET designation = ? WHERE id = ? AND user_id = ?').run(designation, id, req.user.id);
            return sendSuccess(res, { designation }, 'Designation updated');
        } catch (error) {
            return sendError(res, 'Failed to update designation', 500);
        }
    },
    getDesignations: async (req, res) => {
        try {
            const list = await db.prepare('SELECT DISTINCT designation FROM employees WHERE user_id = ?').all(req.user.id);
            return sendSuccess(res, list.map(item => item.designation || 'Associate'), 'Designations retrieved');
        } catch (error) {
            return sendError(res, 'Failed to retrieve designations', 500);
        }
    },

    // Shifts
    setShift: async (req, res) => {
        const { id } = req.params;
        const { shift } = req.body;
        try {
            await db.prepare('UPDATE employees SET shift = ? WHERE id = ? AND user_id = ?').run(shift, id, req.user.id);
            return sendSuccess(res, { shift }, 'Shift updated');
        } catch (error) {
            return sendError(res, 'Failed to update shift', 500);
        }
    },
    getShift: async (req, res) => {
        const { id } = req.params;
        try {
            const staff = await db.prepare('SELECT shift FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            return sendSuccess(res, { shift: staff?.shift || 'General Shift (9 AM - 6 PM)' }, 'Shift retrieved');
        } catch (error) {
            return sendError(res, 'Failed to retrieve shift', 500);
        }
    },

    // Roles and Permissions
    setRoles: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare('UPDATE employees SET roles = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(req.body.roles || []), id, req.user.id);
            return sendSuccess(res, req.body, 'Roles updated');
        } catch (error) {
            return sendError(res, 'Failed to update roles', 500);
        }
    },
    getRoles: async (req, res) => {
        const { id } = req.params;
        try {
            const staff = await db.prepare('SELECT roles FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            return sendSuccess(res, JSON.parse(staff?.roles || '[]'), 'Roles retrieved');
        } catch (error) {
            return sendError(res, 'Failed to retrieve roles', 500);
        }
    },
    setPermissions: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare('UPDATE employees SET permissions = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(req.body.permissions || []), id, req.user.id);
            return sendSuccess(res, req.body, 'Permissions updated');
        } catch (error) {
            return sendError(res, 'Failed to update permissions', 500);
        }
    },
    getPermissions: async (req, res) => {
        const { id } = req.params;
        try {
            const staff = await db.prepare('SELECT permissions FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            return sendSuccess(res, JSON.parse(staff?.permissions || '[]'), 'Permissions retrieved');
        } catch (error) {
            return sendError(res, 'Failed to retrieve permissions', 500);
        }
    },

    // Block / Unblock
    blockStaff: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare("UPDATE employees SET status = 'blocked' WHERE id = ? AND user_id = ?").run(id, req.user.id);
            return sendSuccess(res, null, 'Staff blocked successfully');
        } catch (error) {
            return sendError(res, 'Failed to block staff', 500);
        }
    },
    unblockStaff: async (req, res) => {
        const { id } = req.params;
        try {
            await db.prepare("UPDATE employees SET status = 'active' WHERE id = ? AND user_id = ?").run(id, req.user.id);
            return sendSuccess(res, null, 'Staff unblocked successfully');
        } catch (error) {
            return sendError(res, 'Failed to unblock staff', 500);
        }
    },

    // Notes
    addNote: async (req, res) => {
        const { id } = req.params;
        const { note } = req.body;
        try {
            const staff = await db.prepare('SELECT notes FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            const notes = JSON.parse(staff?.notes || '[]');
            notes.push({ id: Date.now().toString(), text: note, created_at: new Date().toISOString() });
            await db.prepare('UPDATE employees SET notes = ? WHERE id = ? AND user_id = ?').run(JSON.stringify(notes), id, req.user.id);
            return sendSuccess(res, notes, 'Note added successfully');
        } catch (error) {
            return sendError(res, 'Failed to add note', 500);
        }
    },
    getNotes: async (req, res) => {
        const { id } = req.params;
        try {
            const staff = await db.prepare('SELECT notes FROM employees WHERE id = ? AND user_id = ?').get(id, req.user.id);
            return sendSuccess(res, JSON.parse(staff?.notes || '[]'), 'Notes retrieved');
        } catch (error) {
            return sendError(res, 'Failed to retrieve notes', 500);
        }
    },

    // Attendance, Payroll, Leave reports and details
    getAttendance: async (req, res) => {
        const { id } = req.params;
        try {
            const records = await db.prepare('SELECT * FROM attendance WHERE employee_id = ? AND user_id = ?').all(id, req.user.id);
            return sendSuccess(res, records, 'Attendance retrieved');
        } catch (error) {
            return sendError(res, 'Failed to retrieve attendance', 500);
        }
    },
    getPayroll: async (req, res) => {
        const { id } = req.params;
        try {
            const records = await db.prepare('SELECT * FROM payroll WHERE employee_id = ? AND user_id = ?').all(id, req.user.id);
            return sendSuccess(res, records, 'Payroll retrieved');
        } catch (error) {
            return sendError(res, 'Failed to retrieve payroll', 500);
        }
    },
    getLeave: async (req, res) => {
        return sendSuccess(res, { leave_balance: 14, consumed: 4 }, 'Leave retrieved');
    },

    // Activity, History, Timeline
    getActivity: async (req, res) => {
        return sendSuccess(res, [
            { id: '1', action: 'Login Approved', timestamp: new Date().toISOString() },
            { id: '2', action: 'Profile Created', timestamp: new Date().toISOString() }
        ], 'Activity retrieved');
    },

    // Import / Export
    importStaff: async (req, res) => {
        const rawList = req.body?.staff || req.body?.employees || req.body?.data || (Array.isArray(req.body) ? req.body : null);
        if (!rawList || !Array.isArray(rawList) || rawList.length === 0) {
            return sendError(res, 'Staff array is required', 400);
        }

        const toNum = (val, fallback = 0) => {
            if (val === undefined || val === null || val === '') return fallback;
            const n = Number(val);
            return Number.isNaN(n) ? fallback : n;
        };
        const toNullableNum = (val) => {
            if (val === undefined || val === null || val === '') return null;
            const n = Number(val);
            return Number.isNaN(n) ? null : n;
        };
        const toStr = (val, fallback = null) => {
            if (val === undefined || val === null) return fallback;
            const s = String(val).trim();
            return s === '' ? fallback : s;
        };
        const toJsonOrStr = (val) => {
            if (val === undefined || val === null || val === '') return null;
            return typeof val === 'string' ? val : JSON.stringify(val);
        };

        try {
            await initColumns();
            const now = new Date().toISOString();

            const importTx = db.transaction(async () => {
                const insertStmt = db.prepare(`
                    INSERT INTO employees (
                        user_id, name, role, email, phone, salary, status, hire_date,
                        department, designation, emergency_contact, bank_details, address,
                        shift, notes, salary_structure, roles, permissions, profile_photo,
                        documents, salary_type, performance_rating, target_score, leave_balance,
                        deduct_tds, monthly_leave_quota, annual_bonus, annual_bonus_pct,
                        weekly_off, esi_number, employee_code, city, state, pincode,
                        pan_number, pf_number, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `);

                for (let idx = 0; idx < rawList.length; idx++) {
                    const item = rawList[idx];
                    const name = toStr(item.name);
                    if (!name) {
                        throw new Error('Staff name is required for all imported employees');
                    }
                    const empCode = toStr(item.employee_code, `EMP-${Date.now().toString().slice(-4)}${idx + 1}`);

                    await insertStmt.run(
                        req.user.id,
                        name,
                        toStr(item.role || item.designation, 'Staff'),
                        toStr(item.email, null),
                        toStr(item.phone, null),
                        toNum(item.salary, 0),
                        toStr(item.status, 'active'),
                        toStr(item.hire_date, now.slice(0, 10)),
                        toStr(item.department, null),
                        toStr(item.designation || item.role, null),
                        toJsonOrStr(item.emergency_contact),
                        toJsonOrStr(item.bank_details),
                        toStr(item.address, null),
                        toStr(item.shift, 'General (9AM - 6PM)'),
                        toStr(item.notes, null),
                        toJsonOrStr(item.salary_structure),
                        toJsonOrStr(item.roles),
                        toJsonOrStr(item.permissions),
                        toStr(item.profile_photo, null),
                        toJsonOrStr(item.documents),
                        toStr(item.salary_type, 'Monthly'),
                        toStr(item.performance_rating, null),
                        toStr(item.target_score, null),
                        toStr(item.leave_balance, null),
                        toStr(item.deduct_tds, null),
                        toStr(item.monthly_leave_quota, null),
                        toStr(item.annual_bonus, null),
                        toNullableNum(item.annual_bonus_pct),
                        toStr(item.weekly_off, null),
                        toStr(item.esi_number, null),
                        empCode,
                        toStr(item.city, null),
                        toStr(item.state, null),
                        toStr(item.pincode, null),
                        toStr(item.pan_number, null),
                        toStr(item.pf_number, null),
                        toStr(item.created_at, now),
                        now
                    );
                }
                return rawList.length;
            });

            const count = await importTx();
            return sendSuccess(res, { count }, `${count} staff employee(s) imported successfully`);
        } catch (error) {
            console.error('[Staff Controller] Error importing staff:', error);
            return sendError(res, error.message || 'Failed to import staff', 500);
        }
    },
    exportStaff: async (req, res) => {
        try {
            await initColumns();
            const staff = await db.prepare('SELECT * FROM employees WHERE user_id = ? ORDER BY id ASC').all(req.user.id);
            return sendSuccess(res, staff, 'Staff exported successfully');
        } catch (error) {
            return sendError(res, 'Export failed', 500);
        }
    },

    // Analytics and Reports
    getAnalytics: async (req, res) => {
        return sendSuccess(res, { active_projects: 3, task_completion_rate: '94%' }, 'Analytics retrieved');
    },
    getReportDepartment: async (req, res) => {
        return sendSuccess(res, { Sales: 10, HR: 4, Operations: 12 }, 'Department report retrieved');
    },
    getReportDesignation: async (req, res) => {
        return sendSuccess(res, { Manager: 3, Associate: 15 }, 'Designation report retrieved');
    },
    getReportAttendance: async (req, res) => {
        return sendSuccess(res, { present_today: '95%', late_today: '2%' }, 'Attendance report retrieved');
    },
    getReportPayroll: async (req, res) => {
        return sendSuccess(res, { total_payroll: 1250000, paid_this_month: 1250000 }, 'Payroll report retrieved');
    },
    getReportPerformance: async (req, res) => {
        return sendSuccess(res, { average_rating: 4.6 }, 'Performance report retrieved');
    },

    // Dashboard Summary
    getDashboardSummary: async (req, res) => {
        try {
            const total = await db.prepare('SELECT COUNT(*) as count FROM employees WHERE user_id = ?').get(req.user.id);
            const active = await db.prepare("SELECT COUNT(*) as count FROM employees WHERE user_id = ? AND status = 'active'").get(req.user.id);
            return sendSuccess(res, {
                total_headcount: total?.count || 0,
                active_headcount: active?.count || 0,
                satisfaction_index: '92%'
            }, 'Dashboard summary retrieved');
        } catch (error) {
            return sendError(res, 'Failed to retrieve dashboard summary', 500);
        }
    }
};

module.exports = staffController;
