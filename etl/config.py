"""Settings. Keys come from environment variables (GitHub secrets) only."""
from __future__ import annotations

import os

SUPABASE_URL = os.environ.get("SUPABASE_URL", "").strip() or "https://ybkldfcilvibryoxcuvq.supabase.co"

# Move off Google (Amit, 17 Dec 2026): the team list and Stage Changed (Version 2) are read from their Zoho copies through the
# zoho-sheets-mirror read gateway (CSV of one Zoho tab). Stage V2 needs a key: this project's SUPABASE_SERVICE_KEY (header x-read-key).
ZOHO_READ = "https://zoho-sheets-mirror.amitray.workers.dev/read/"
# Team sheet (Zoho team_members_data_amit > Teamlist): caller -> team mapping (Caller Name, Team Name, Vertical, Analyst)
TEAM_CSV_URL = ZOHO_READ + "teamlist.csv"
# Team sheet used by the Ozonetel pipeline to keep only our agents (3rd column)
OZONETEL_TEAM_URL = os.environ.get("TEAM_SHEET_URL", "").strip() or TEAM_CSV_URL

MANUAL_CSV_URL = ("https://docs.google.com/spreadsheets/d/e/2PACX-1vTN5y1tWu18GfvHx3l5wUEgW_b1CpsweZcoAOzK6Erqe2ATvTNhdFFvkc0b32QNGO3"
                  "pk1d3ACiAoSS6/pub?gid=1479782046&single=true&output=csv")
STAGE_CSV_URL = ZOHO_READ + "stage_v2.csv"      # Zoho copy keeps 60 days

ACEFONE_URL = "https://api.acefone.in/v1/call/records"
MCUBE_URL = "https://config.mcube.com/Restmcube-api/callsdatabydate"
OZONETEL_URL = "https://in1-ccaas-api.ozonetel.com/ca_reports/fetchCDRDetails"

KEEP_DAYS = 90          # stage changes kept this long (Part Wise looks back 4 months via history zips); daily summaries kept forever
CALL_KEEP_DAYS = 60     # individual dialler calls and manual calls kept this long (Amit, 25 Nov 2026: 90 days outgrew the free database);
                        # agent_day / stage_day for older days are never rebuilt or deleted
REWIND_MIN = 30         # re-read this much before the last stored call (duplicates are dropped by id)
LAG_MIN = 5             # don't read the last 5 minutes (durations still settling)

BQ_PROJECT = "studious-apex-488820-c3"   # only for the one-time copy of history
BQ_DATASET = "crm_dashboard"
