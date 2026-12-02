import { and, eq, gt, inArray } from 'drizzle-orm'
import { getDb, type Database } from '~/server/db/client'
import { segment, segmentDetail, segmentUser } from '~/server/db/schema'
import {
  LOCATION_SEGMENT_COUNT,
  LOCATION_SEGMENT_NAME,
  normalizeLocationIds,
} from '~/core/access/location-ids'

/**
 * WHERE-part that restricts a query to the Lokasi segment. Shared by every query that reads
 * locations, so "which segment is the location segment" has exactly one definition on the server.
 */
export function onlyLocationSegment() {
  return and(eq(segment.name, LOCATION_SEGMENT_NAME), eq(segment.count, LOCATION_SEGMENT_COUNT))
}

/**
 * The locations each user may receive at, sorted and without duplicates.
 *
 * A user appears in the result only when they have at least one location, so callers read it with
 * `?? []`. A user with no row gets no access at all: that is the rule, not an error.
 *
 * The location id comes from `segment_detail`, not from `segment_user.location_id`: the detail is
 * the source of truth, and the copy in `segment_user` may be stale. Rows of any other segment
 * (for example Business Type, whose details carry the same location_id as their parent location)
 * are ignored, and so is a location_id of 0, which is how the ERP stores "none".
 */
export async function getLocationIdsByUser(
  userIds: readonly string[],
  db: Database = getDb(),
): Promise<Map<string, string[]>> {
  const result = new Map<string, string[]>()
  const ids = [...new Set(userIds)].map((id) => BigInt(id))
  if (ids.length === 0) return result

  const rows = await db
    .selectDistinct({ userId: segmentUser.userId, locationId: segmentDetail.locationId })
    .from(segmentUser)
    .innerJoin(segmentDetail, eq(segmentDetail.segmentDetailId, segmentUser.segmentDetailId))
    .innerJoin(segment, eq(segment.segmentId, segmentDetail.segmentId))
    .where(
      and(
        inArray(segmentUser.userId, ids),
        onlyLocationSegment(),
        gt(segmentDetail.locationId, 0n),
      ),
    )

  const grouped = new Map<string, string[]>()
  for (const row of rows) {
    if (row.userId === null || row.locationId === null) continue
    const key = String(row.userId)
    const list = grouped.get(key) ?? []
    list.push(String(row.locationId))
    grouped.set(key, list)
  }
  for (const [userId, list] of grouped) result.set(userId, normalizeLocationIds(list))
  return result
}
