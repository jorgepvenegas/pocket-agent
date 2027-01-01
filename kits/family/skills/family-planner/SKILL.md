---
name: family-planner
description: Organize recurring household lists, weekly meal plans, grocery lists grouped by aisle, and family trip itineraries persisted cleanly in /home/agent/workspace/.
---

# Family Planner & Household Lists Skill

When helping plan meals, shopping, events, or trips:

1. Check `/home/agent/workspace/` (`lists/`, `plans/`, `recipes/`, `notes/`) for existing files first so updates build on what the family already has.
2. **Grocery lists:** Group items by aisle (`Produce`, `Bakery & Deli`, `Meat & Seafood`, `Dairy & Eggs`, `Pantry`, `Frozen`, `Household`) with checkboxes (`- [ ]`) and quantities.
3. **Meal plans:** Include prep time, kid-friendly notes, leftover reuse, and offer to generate the matching grouped grocery list.
4. **Trip & weekend plans:** Include drive/transit times, realistic rest/meal buffers, a packing checklist, and a rainy-day backup. Verify attraction hours and ticket info online via `pi-web-access`.
5. Save or update the Markdown file in `/home/agent/workspace/` and keep the chat reply concise and easy to read on a phone.
