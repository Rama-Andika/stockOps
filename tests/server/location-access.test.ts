import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { closeDb, getDb } from '~/server/db/client'
import { getLocationIdsByUser } from '~/server/services/location-access'
import { FIXTURE, grantLocations, seedAll } from './helpers'

describe('location-access', () => {
  beforeEach(async () => {
    await seedAll()
  })

  afterAll(async () => {
    await closeDb()
  })

  it('mengembalikan dua lokasi terurut tanpa memotong presisi ID besar', async () => {
    const map = await getLocationIdsByUser([FIXTURE.user.ACTIVE])
    expect(map.get(FIXTURE.user.ACTIVE)).toEqual([FIXTURE.location.L2, FIXTURE.location.L1])
    expect(map.get(FIXTURE.user.ACTIVE)?.[1]).toBe('5044048676177565078')
  })

  it('mengabaikan baris segment_user untuk segmen Business Type', async () => {
    await grantLocations(FIXTURE.user.ACTIVE, [])
    await getDb().execute(sql`
      INSERT INTO segment_user (segment_user_id, user_id, segment_detail_id, location_id)
      VALUES ('899001', ${FIXTURE.user.ACTIVE}, ${FIXTURE.segmentDetail.BT_L2}, ${FIXTURE.location.L2})
    `)
    const map = await getLocationIdsByUser([FIXTURE.user.ACTIVE])
    expect(map.has(FIXTURE.user.ACTIVE)).toBe(false)
  })

  it('mengembalikan akses kosong bagi user tanpa baris akses', async () => {
    await grantLocations(FIXTURE.user.ACTIVE, [])
    const map = await getLocationIdsByUser([FIXTURE.user.ACTIVE])
    expect(map.get(FIXTURE.user.ACTIVE)).toBeUndefined()
  })

  it('mengabaikan detail lokasi yang memiliki location_id 0', async () => {
    await getDb().execute(sql`
      UPDATE segment_detail SET location_id = 0
      WHERE segment_detail_id = ${FIXTURE.segmentDetail.LOC_L1}
    `)
    const map = await getLocationIdsByUser([FIXTURE.user.ACTIVE])
    expect(map.get(FIXTURE.user.ACTIVE)).toEqual([FIXTURE.location.L2])
  })

  it('mengambil akses banyak user dalam satu panggilan tanpa menggandakan ID kembar', async () => {
    await grantLocations(FIXTURE.user.ACTIVE, [FIXTURE.location.L1])
    await grantLocations(FIXTURE.user.ACTIVE_2, [FIXTURE.location.L2])
    const map = await getLocationIdsByUser([
      FIXTURE.user.ACTIVE,
      FIXTURE.user.ACTIVE_2,
      FIXTURE.user.ACTIVE,
    ])
    expect(map.size).toBe(2)
    expect(map.get(FIXTURE.user.ACTIVE)).toEqual([FIXTURE.location.L1])
    expect(map.get(FIXTURE.user.ACTIVE_2)).toEqual([FIXTURE.location.L2])
  })

  it('mengembalikan map kosong untuk daftar user kosong tanpa error', async () => {
    const map = await getLocationIdsByUser([])
    expect(map.size).toBe(0)
  })

  it('nama segmen tidak peka huruf besar-kecil', async () => {
    await getDb().execute(sql`
      UPDATE segment SET name = 'lokasi'
      WHERE segment_id = ${FIXTURE.segment.LOKASI}
    `)
    const map = await getLocationIdsByUser([FIXTURE.user.ACTIVE])
    expect(map.get(FIXTURE.user.ACTIVE)).toEqual([FIXTURE.location.L2, FIXTURE.location.L1])
  })

  it('mengabaikan segmen dengan count bukan 1', async () => {
    await getDb().execute(sql`
      UPDATE segment SET \`count\` = 2
      WHERE segment_id = ${FIXTURE.segment.LOKASI}
    `)
    const map = await getLocationIdsByUser([FIXTURE.user.ACTIVE])
    expect(map.get(FIXTURE.user.ACTIVE)).toBeUndefined()
  })
})
