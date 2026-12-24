import re

with open('D:/Pragmatics1/src/pages/VyavasthaPurchaseRequestsPage.jsx', 'r', encoding='utf-8') as f:
    content = f.read()

# 1. Add canDelete function after canReject
old_canReject = "  const canReject = () => canApprove();\n\n  const loadRecords"
new_canReject = "  const canReject = () => canApprove();\n\n  const canDelete = () => isAdmin();\n\n  const loadRecords"
content = content.replace(old_canReject, new_canReject)

# 2. Add Delete button in the row actions div
old_actions = "                          <div className=\"vy-purchase-row-actions\">\n                            <button type=\"button\" className=\"button-secondary button-small\" onClick={() => openDetail(record)}>View</button>\n                            <button type=\"button\" className=\"button-secondary button-small\" onClick={() => printIndividual(record)}>Print</button>\n                          </div>"
new_actions = "                          <div className=\"vy-purchase-row-actions\">\n                            <button type=\"button\" className=\"button-secondary button-small\" onClick={() => openDetail(record)}>View</button>\n                            {canDelete() && (\n                              <button\n                                type=\"button\"\n                                className=\"button-secondary button-small danger-button\"\n                                onClick={() => confirmDelete(record.prNumber, record.id)}\n                              >\n                                Delete\n                              </button>\n                            )}\n                            <button type=\"button\" className=\"button-secondary button-small\" onClick={() => printIndividual(record)}>Print</button>\n                          </div>"
content = content.replace(old_actions, new_actions)

# 3. Add confirmDelete function after deselectAll
old_deselectAll = "  const deselectAll = () => setSelectedPRNumbers(new Set());\n\n  const openCreate"
new_deselectAll = "  const deselectAll = () => setSelectedPRNumbers(new Set());\n\n  // Confirm delete dialog\n  const confirmDelete = (prNumber, prId) => {\n    if (!window.confirm(`Delete Purchase Request ${prNumber}?\\n\\nThis will permanently delete the request and its associated item lines, attachments, and approval records. This action cannot be undone.`)) return;\n    deletePurchaseRequest(prId);\n  };\n\n  const openCreate"
content = content.replace(old_deselectAll, new_deselectAll)

# 4. Add deletePurchaseRequest function after deselectAll (before confirmDelete was added, so after deselectAll)
# Actually, let me add it after the deselectAll function

# Find where to add the deletePurchaseRequest function
# Let me add it after the deselectAll function and before confirmDelete

# The confirmDelete function calls deletePurchaseRequest, so I need to add that function
# Let me add it after the deselectAll function

# Find the line with deselectAll closing
old_end_deselectAll = "  const deselectAll = () => setSelectedPRNumbers(new Set());\n\n  // Confirm delete dialog"
# Actually, let me just add the deletePurchaseRequest function after the deselectAll function

# Let me re-approach: add the function after the closeDialog function or similar

# Find closeDialog
old_closeDialog = "  const closeDialog = () => {\n    if (working) return;\n    setDialog(null);\n    setDetail(null);\n    setItemDecision(null);\n    setReason('');\n    setError('');\n  };\n\n  const openCreate"
new_closeDialog = "  const closeDialog = () => {\n    if (working) return;\n    setDialog(null);\n    setDetail(null);\n    setItemDecision(null);\n    setReason('');\n    setError('');\n  };\n\n  // Delete purchase request\n  const deletePurchaseRequest = async (prId) => {\n    setWorking(true);\n    setError('');\n    try {\n      const response = await fetch(`/api/vyavastha/purchase-requests/\${prId}`, {\n        method: 'DELETE',\n        headers: { ...authHeaders() }\n      });\n      const result = await response.json();\n      if (!response.ok) throw new Error(result.error || 'Delete failed');\n      window.alert('Purchase Request deleted successfully.');\n      setWorking(false);\n      setSelectedPRNumbers(new Set());\n      await loadRecords();\n    } catch (error) {\n      setError(error.message || 'Failed to delete purchase request');\n      setWorking(false);\n    }\n  };\n\n  const openCreate"
content = content.replace(old_closeDialog, new_closeDialog)

with open('D:/Pragmatics1/src/pages/VyavasthaPurchaseRequestsPage.jsx', 'w', encoding='utf-8') as f:
    f.write(content)

print('Delete button and functions added to VyavasthaPurchaseRequestsPage.jsx')