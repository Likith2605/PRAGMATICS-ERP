import re

# Read the file
with open('D:/Pragmatics1/src/pages/ConsumablesStorePage.jsx', 'r', encoding='utf-8') as f:
    content = f.read()

# 2. Remove the request-related state variables (prForm, prFiles, prExistingAttachments, etc.)
# and related search/filter state
content = content.replace("""  const importInputRef = useRef(null);
  const [prForm, setPrForm] = useState(() => ({
    requestDate: new Date().toISOString().slice(0, 10),
    department: auth?.activeDepartment || auth?.department || '',
    priority: 'NORMAL',
    purpose: '',
    remarks: '',
    lines: [emptyRequestLine()]
  }));
  const [prFiles, setPrFiles] = useState([]);
  const [prExistingAttachments, setPrExistingAttachments] = useState([]);
  const [prLoadedId, setPrLoadedId] = useState('');""",
"""  const importInputRef = useRef(null);""")

# Also remove the request-related filter state
content = content.replace("""  const [requestSearch, setRequestSearch] = useState('');""", "")
content = content.replace("""  const [requestFiltersOpen, setRequestFiltersOpen] = useState(false);""", "")
content = content.replace("""  const [requestApprovalFilter, setRequestApprovalFilter] = useState('all');""", "")
content = content.replace("""  const [requestStatusFilter, setRequestStatusFilter] = useState('all');""", "")
content = content.replace("""  const [requestDeptFilter, setRequestDeptFilter] = useState('all');""", "")
content = content.replace("""  const [requestFrom, setRequestFrom] = useState('');""", "")
content = content.replace("""  const [requestTo, setRequestTo] = useState('');""", "")
content = content.replace("""  const [draftApprovalFilter, setDraftApprovalFilter] = useState('all');""", "")
content = content.replace("""  const [draftStatusFilter, setDraftStatusFilter] = useState('all');""", "")
content = content.replace("""  const [draftDeptFilter, setDraftDeptFilter] = useState('all');""", "")
content = content.replace("""  const [draftFrom, setDraftFrom] = useState('');""", "")
content = content.replace("""  const [draftTo, setDraftTo] = useState('');""", "")

# Remove the materialRequests state (used for consumables purchase requests)
content = content.replace("  const [materialRequests, setMaterialRequests] = useState([]);\n", "")

# Remove the outwardIssueOpen state (this might be used for other purposes, let me check)
# Actually, let me keep outwardIssueOpen as it might be used for the outward section

# Write the modified file
with open('D:/Pragmatics1/src/pages/ConsumablesStorePage.jsx', 'w', encoding='utf-8') as f:
    f.write(content)

print('Request state removed, length:', len(content))