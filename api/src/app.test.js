const request = require('supertest')
const mongoose = require('mongoose')

process.env.mongoUrl = process.env.mongoUrl || 'mongodb://localhost:27017/test'

const app = require('./app')
const Account = require('./db/Account')

beforeEach(async () => {
  await Account.remove({})
})

describe('Sanity test express', () => {
  it('should boot up!', async () => {
    const response = await request(app).get('/')

    expect(response.statusCode).toEqual(200)
  })
})

describe('edgecases', () => {
  it("returns 404 on a route that doesn't exist", async () => {
    const response = await request(app).get('/banana')

    expect(response.statusCode).toEqual(404)
  })
})

describe('auth', () => {
  describe('happy path', () => {
    it('allows you to register and login with a user', async () => {
      const registerResponse = await request(app)
        .post('/auth/register')
        .type('form')
        .send({ username: 'secrete-username', password: 'secret-password' })

      expect(registerResponse.statusCode).toEqual(200)

      const loginResponse = await request(app)
        .post('/auth/login')
        .type('form')
        .send({ username: 'secrete-username', password: 'secret-password' })

      expect(loginResponse.statusCode).toEqual(200)

      const logoutResponse = await request(app).get('/auth/logout')

      expect(logoutResponse.statusCode).toEqual(200)
    })
  })

  describe('edge cases', () => {
    it("doesn't allow you to register the same user twice", async () => {
      const registerResponse = await request(app)
        .post('/auth/register')
        .type('form')
        .send({ username: 'secrete-username', password: 'secret-password' })

      expect(registerResponse.statusCode).toEqual(200)

      const badRegisterResponse = await request(app)
        .post('/auth/register')
        .type('form')
        .send({ username: 'secrete-username', password: 'secret-password' })

      expect(badRegisterResponse.statusCode).toEqual(500)
    })
  })
})

describe('wish authorization', () => {
  const wishes = () => mongoose.connection.collection('wish')

  const loginAs = async (username, role) => {
    await new Promise((resolve, reject) =>
      Account.register(new Account({ username, role }), 'test-password', err =>
        err ? reject(err) : resolve()
      )
    )
    const agent = request.agent(app)
    const loginResponse = await agent
      .post('/auth/login')
      .type('form')
      .send({ username, password: 'test-password' })
    expect(loginResponse.statusCode).toEqual(200)
    return agent
  }

  const accountId = async username =>
    String((await Account.findOne({ username }))._id)

  let owner, other, admin, ownerWishId, otherWishId

  beforeEach(async () => {
    await wishes().deleteMany({})
    owner = await loginAs('wish-owner', 'user')
    other = await loginAs('wish-other', 'manager')
    admin = await loginAs('wish-admin', 'admin')
    ownerWishId = (await wishes().insertOne({
      firstName: 'OwnerChild',
      userId: await accountId('wish-owner')
    })).insertedId.toString()
    otherWishId = (await wishes().insertOne({
      firstName: 'OtherChild',
      userId: await accountId('wish-other')
    })).insertedId.toString()
  })

  describe('rejects anonymous callers with 401', () => {
    it('on findAll', async () => {
      const response = await request(app).get('/wish/findAll')
      expect(response.statusCode).toEqual(401)
    })

    it('on findOneById', async () => {
      const response = await request(app).get(`/wish/findOneById/${ownerWishId}`)
      expect(response.statusCode).toEqual(401)
    })

    it('on delete', async () => {
      const response = await request(app).delete(`/wish/delete/${ownerWishId}`)
      expect(response.statusCode).toEqual(401)
      expect(await wishes().countDocuments()).toEqual(2)
    })

    it('on update', async () => {
      const response = await request(app)
        .put(`/wish/update/${ownerWishId}`)
        .type('form')
        .send({ orgId: 'attacker' })
      expect(response.statusCode).toEqual(401)
    })

    it('on create', async () => {
      const response = await request(app)
        .post('/wish/create')
        .type('form')
        .send({ firstName: 'Anon' })
      expect(response.statusCode).toEqual(401)
      expect(await wishes().countDocuments()).toEqual(2)
    })
  })

  describe('scopes non-admin callers to their own wishes', () => {
    it('findAll returns only the caller’s wishes', async () => {
      const response = await other.get('/wish/findAll')
      expect(response.statusCode).toEqual(200)
      expect(response.body.map(w => w.firstName)).toEqual(['OtherChild'])
    })

    it('findOneById returns 404 for another user’s wish', async () => {
      const response = await other.get(`/wish/findOneById/${ownerWishId}`)
      expect(response.statusCode).toEqual(404)
      expect(response.body.firstName).toBeUndefined()
    })

    it('findOneById returns the caller’s own wish', async () => {
      const response = await owner.get(`/wish/findOneById/${ownerWishId}`)
      expect(response.statusCode).toEqual(200)
      expect(response.body.firstName).toEqual('OwnerChild')
    })

    it('update cannot modify another user’s wish', async () => {
      const response = await other
        .put(`/wish/update/${ownerWishId}`)
        .type('form')
        .send({ orgId: 'attacker' })
      expect(response.statusCode).toEqual(400)
      const stored = await wishes().findOne({ firstName: 'OwnerChild' })
      expect(stored.orgId).toBeUndefined()
    })

    it('update modifies the caller’s own wish', async () => {
      const response = await owner
        .put(`/wish/update/${ownerWishId}`)
        .type('form')
        .send({ orgId: 'org-1' })
      expect(response.statusCode).toEqual(200)
      expect(response.body.orgId).toEqual('org-1')
    })

    it('delete cannot remove another user’s wish', async () => {
      const response = await other.delete(`/wish/delete/${ownerWishId}`)
      expect(response.statusCode).toEqual(404)
      expect(await wishes().countDocuments({ firstName: 'OwnerChild' })).toEqual(1)
    })

    it('delete removes the caller’s own wish', async () => {
      const response = await owner.delete(`/wish/delete/${ownerWishId}`)
      expect(response.statusCode).toEqual(200)
      expect(await wishes().countDocuments({ firstName: 'OwnerChild' })).toEqual(0)
    })

    it('create records the session user as owner, ignoring a client-supplied userId', async () => {
      const response = await other
        .post('/wish/create')
        .type('form')
        .send({ firstName: 'Spoofed', userId: await accountId('wish-owner') })
      expect(response.statusCode).toEqual(200)
      expect(response.body.userId).toEqual(await accountId('wish-other'))
    })
  })

  describe('admin', () => {
    it('findAll returns every wish', async () => {
      const response = await admin.get('/wish/findAll')
      expect(response.statusCode).toEqual(200)
      expect(response.body.map(w => w.firstName).sort()).toEqual([
        'OtherChild',
        'OwnerChild'
      ])
    })

    it('can delete any wish', async () => {
      const response = await admin.delete(`/wish/delete/${otherWishId}`)
      expect(response.statusCode).toEqual(200)
      expect(await wishes().countDocuments()).toEqual(1)
    })
  })
})
